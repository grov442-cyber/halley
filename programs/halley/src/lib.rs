//! Halley guard.
//!
//! Touch markets on the PREDICT pm-AMM ("SOL touches $50 before Friday?") that are opened, touched and settled
//! on chain from Pyth, with no one deciding the outcome:
//! - `create_touch_market` lists a market only when a fresh, fully verified Pyth price is on the safe side of the
//!   line. A PDA of this program is the pm-AMM market authority, so only this program can resolve it.
//! - `record_touch` is open to anyone: bring a fully verified Pyth price inside the window that is at or through
//!   the line, and the touch is latched on chain.
//! - `resolve` is open to anyone: YES once a touch is on record, NO after expiry plus a grace window.
//! - `pay_at_touch`: once a touch is latched, the reserve buys the now-certain YES at 1 USDC each, so cover pays at
//!   the touch instead of at expiry. `vault_claim` collects those YES at expiry. The pm-AMM pays the creator half of
//!   every swap fee to the authority's USDC account, which is the reserve, so trading refills the payouts.
//! - `seal_odds` writes a hash of a batch of Halley's odds on chain before the outcomes are known.
use anchor_lang::prelude::*;
use anchor_lang::solana_program::instruction::{AccountMeta, Instruction};
use anchor_lang::solana_program::program::invoke_signed;
use anchor_spl::associated_token::AssociatedToken;
use anchor_spl::token::{self, Mint, Token, TokenAccount, TransferChecked};

pub mod logic;
use logic::*;

declare_id!("83UACmXh9BSawuPBUgLKaEngLRPTFrKPbihoxAathw6N");

pub const PM_AMM_ID: Pubkey = pubkey!("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
pub const PYTH_RECEIVER_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
pub const TOKEN_METADATA_ID: Pubkey = pubkey!("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");

pub const CONFIG_SEED: &[u8] = b"config";
pub const AUTHORITY_SEED: &[u8] = b"authority";
pub const FEED_SEED: &[u8] = b"feed";
pub const TOUCH_SEED: &[u8] = b"touch";
pub const SEAL_SEED: &[u8] = b"seal";

const IX_INITIALIZE_MARKET: [u8; 8] = [35, 35, 189, 193, 155, 48, 170, 203];
const IX_RESOLVE_MARKET: [u8; 8] = [155, 23, 80, 173, 46, 74, 23, 239];
const IX_CLAIM_WINNINGS: [u8; 8] = [161, 215, 24, 59, 14, 236, 242, 221];

#[program]
pub mod halley {
    use super::*;

    pub fn initialize(ctx: Context<Initialize>, keeper: Pubkey, grace_secs: i64) -> Result<()> {
        require!((60..=86_400).contains(&grace_secs), HalleyError::BadConfig);
        let c = &mut ctx.accounts.config;
        c.admin = ctx.accounts.admin.key();
        c.keeper = keeper;
        c.collateral_mint = ctx.accounts.collateral_mint.key();
        c.grace_secs = grace_secs;
        c.bump = ctx.bumps.config;
        c.authority_bump = Pubkey::find_program_address(&[AUTHORITY_SEED], &crate::ID).1;
        Ok(())
    }

    pub fn set_config(ctx: Context<AdminOnly>, keeper: Pubkey, grace_secs: i64, paused: bool) -> Result<()> {
        require!((60..=86_400).contains(&grace_secs), HalleyError::BadConfig);
        let c = &mut ctx.accounts.config;
        c.keeper = keeper;
        c.grace_secs = grace_secs;
        c.paused = paused;
        Ok(())
    }

    /// Registers (or updates) a Pyth feed the program accepts.
    pub fn upsert_feed(
        ctx: Context<UpsertFeed>,
        feed_id: [u8; 32],
        symbol: String,
        max_age_secs: u32,
        max_conf_bps: u16,
        active: bool,
    ) -> Result<()> {
        require!(!symbol.is_empty() && symbol.len() <= 12, HalleyError::BadConfig);
        require!((5..=3_600).contains(&max_age_secs) && (1..=1_000).contains(&max_conf_bps), HalleyError::BadConfig);
        let f = &mut ctx.accounts.feed;
        f.feed_id = feed_id;
        let mut s = [0u8; 12];
        s[..symbol.len()].copy_from_slice(symbol.as_bytes());
        f.symbol = s;
        f.max_age_secs = max_age_secs;
        f.max_conf_bps = max_conf_bps;
        f.active = active;
        f.bump = ctx.bumps.feed;
        Ok(())
    }

    /// Lists a touch market on the pm-AMM, with this program's PDA as its only resolver.
    /// `initial_price_bps` is Halley's odds for the touch: the market opens at it, on chain, before the outcome.
    pub fn create_touch_market(
        ctx: Context<CreateTouchMarket>,
        market_id: u64,
        end_ts: i64,
        name: String,
        initial_price_bps: u16,
        barrier: i64,
        dir: u8,
    ) -> Result<()> {
        require!(!ctx.accounts.config.paused, HalleyError::Paused);
        let authority_bump = ctx.accounts.config.authority_bump;
        require!(ctx.accounts.feed.active, HalleyError::FeedInactive);
        require!((1..10_000).contains(&initial_price_bps), HalleyError::BadConfig);
        let (want, _) = Pubkey::find_program_address(&[b"market", &market_id.to_le_bytes()], &PM_AMM_ID);
        require_keys_eq!(want, ctx.accounts.pm_market.key(), HalleyError::WrongMarket);

        let now = Clock::get()?.unix_timestamp;
        let p = read_price(&ctx.accounts.price_update)?;
        check_price(&p, &ctx.accounts.feed.feed_id, ctx.accounts.feed.max_conf_bps).map_err(rule)?;
        check_open(&p, now, ctx.accounts.feed.max_age_secs, dir, barrier, end_ts).map_err(rule)?;

        // pm-AMM initialize_market(market_id, end_ts, name, initial_price_bps), signed by the authority PDA.
        let mut data = IX_INITIALIZE_MARKET.to_vec();
        data.extend_from_slice(&market_id.to_le_bytes());
        data.extend_from_slice(&end_ts.to_le_bytes());
        data.extend_from_slice(&(name.len() as u32).to_le_bytes());
        data.extend_from_slice(name.as_bytes());
        data.extend_from_slice(&initial_price_bps.to_le_bytes());
        let a = &ctx.accounts;
        let ix = Instruction {
            program_id: PM_AMM_ID,
            accounts: vec![
                AccountMeta::new(a.authority.key(), true),
                AccountMeta::new(a.pm_market.key(), false),
                AccountMeta::new_readonly(a.collateral_mint.key(), false),
                AccountMeta::new(a.yes_mint.key(), false),
                AccountMeta::new(a.no_mint.key(), false),
                AccountMeta::new(a.pm_vault.key(), false),
                AccountMeta::new(a.yes_metadata.key(), false),
                AccountMeta::new(a.no_metadata.key(), false),
                AccountMeta::new_readonly(TOKEN_METADATA_ID, false),
                AccountMeta::new_readonly(a.system_program.key(), false),
                AccountMeta::new_readonly(a.token_program.key(), false),
                AccountMeta::new_readonly(a.rent.key(), false),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &[
                a.authority.to_account_info(),
                a.pm_market.to_account_info(),
                a.collateral_mint.to_account_info(),
                a.yes_mint.to_account_info(),
                a.no_mint.to_account_info(),
                a.pm_vault.to_account_info(),
                a.yes_metadata.to_account_info(),
                a.no_metadata.to_account_info(),
                a.token_metadata_program.to_account_info(),
                a.system_program.to_account_info(),
                a.token_program.to_account_info(),
                a.rent.to_account_info(),
                a.pm_program.to_account_info(),
            ],
            &[&[AUTHORITY_SEED, &[authority_bump]]],
        )?;

        let (pm_market, yes_mint, no_mint, feed_id) = (a.pm_market.key(), a.yes_mint.key(), a.no_mint.key(), a.feed.feed_id);
        let t = &mut ctx.accounts.touch;
        t.pm_market = pm_market;
        t.market_id = market_id;
        t.yes_mint = yes_mint;
        t.no_mint = no_mint;
        t.feed_id = feed_id;
        t.barrier = barrier;
        t.expo = p.expo;
        t.dir = dir;
        t.open_price = p.price;
        t.open_bps = initial_price_bps;
        t.start_ts = now;
        t.end_ts = end_ts;
        t.bump = ctx.bumps.touch;
        let c = &mut ctx.accounts.config;
        c.markets += 1;
        emit!(MarketListed { pm_market: t.pm_market, feed_id: t.feed_id, barrier, expo: p.expo, dir, open_price: p.price, open_bps: initial_price_bps, end_ts });
        Ok(())
    }

    /// Anyone: latch a touch from a fully verified Pyth price inside the window.
    pub fn record_touch(ctx: Context<RecordTouch>) -> Result<()> {
        let t = &mut ctx.accounts.touch;
        require!(!t.touched && t.outcome == OUTCOME_OPEN, HalleyError::AlreadyTouched);
        let p = read_price(&ctx.accounts.price_update)?;
        check_price(&p, &t.feed_id, ctx.accounts.feed.max_conf_bps).map_err(rule)?;
        check_touch(&p, t.expo, t.dir, t.barrier, t.start_ts, t.end_ts).map_err(rule)?;
        t.touched = true;
        t.touch_price = p.price;
        t.touch_publish_ts = p.publish_time;
        t.touch_slot = Clock::get()?.slot;
        t.touched_by = ctx.accounts.caller.key();
        ctx.accounts.config.touches += 1;
        emit!(TouchRecorded { pm_market: t.pm_market, price: p.price, publish_time: p.publish_time, by: t.touched_by });
        Ok(())
    }

    /// Anyone: settle the pm-AMM market from what is on record.
    pub fn resolve(ctx: Context<Resolve>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let grace = ctx.accounts.config.grace_secs;
        let t = &mut ctx.accounts.touch;
        let outcome = settle(t.touched, t.outcome, now, t.end_ts, grace).map_err(rule)?;
        let mut data = IX_RESOLVE_MARKET.to_vec();
        data.push(if outcome == OUTCOME_YES { 0 } else { 1 }); // Side::Yes = 0, Side::No = 1
        let ix = Instruction {
            program_id: PM_AMM_ID,
            accounts: vec![AccountMeta::new_readonly(ctx.accounts.authority.key(), true), AccountMeta::new(ctx.accounts.pm_market.key(), false)],
            data,
        };
        invoke_signed(
            &ix,
            &[ctx.accounts.authority.to_account_info(), ctx.accounts.pm_market.to_account_info(), ctx.accounts.pm_program.to_account_info()],
            &[&[AUTHORITY_SEED, &[ctx.accounts.config.authority_bump]]],
        )?;
        t.outcome = outcome;
        t.resolved_ts = now;
        emit!(MarketResolved { pm_market: t.pm_market, yes: outcome == OUTCOME_YES, at: now });
        Ok(())
    }

    /// Cover pays at the touch: once a touch is latched, the reserve buys YES at 1 USDC each.
    pub fn pay_at_touch(ctx: Context<PayAtTouch>, amount: u64) -> Result<()> {
        let t = &ctx.accounts.touch;
        require!(t.touched && t.outcome == OUTCOME_OPEN, HalleyError::NotTouched);
        require!(amount > 0, HalleyError::BadAmount);
        require!(ctx.accounts.reserve.amount >= amount, HalleyError::ReserveEmpty);
        let a = &ctx.accounts;
        token::transfer_checked(
            CpiContext::new(
                a.token_program.to_account_info(),
                TransferChecked {
                    from: a.user_yes.to_account_info(),
                    mint: a.yes_mint.to_account_info(),
                    to: a.authority_yes.to_account_info(),
                    authority: a.user.to_account_info(),
                },
            ),
            amount,
            a.yes_mint.decimals,
        )?;
        let bump = a.config.authority_bump;
        token::transfer_checked(
            CpiContext::new_with_signer(
                a.token_program.to_account_info(),
                TransferChecked {
                    from: a.reserve.to_account_info(),
                    mint: a.collateral_mint.to_account_info(),
                    to: a.user_collateral.to_account_info(),
                    authority: a.authority.to_account_info(),
                },
                &[&[AUTHORITY_SEED, &[bump]]],
            ),
            amount,
            a.collateral_mint.decimals,
        )?;
        let t = &mut ctx.accounts.touch;
        t.paid_at_touch += amount;
        let c = &mut ctx.accounts.config;
        c.payouts += 1;
        c.paid_out += amount;
        emit!(PaidAtTouch { pm_market: t.pm_market, user: ctx.accounts.user.key(), amount });
        Ok(())
    }

    /// Anyone, after a YES resolution: the reserve claims the YES it bought at the touch.
    pub fn vault_claim(ctx: Context<VaultClaim>) -> Result<()> {
        require!(ctx.accounts.touch.outcome == OUTCOME_YES, HalleyError::NotYes);
        let amount = ctx.accounts.authority_yes.amount;
        require!(amount > 0, HalleyError::BadAmount);
        let a = &ctx.accounts;
        let mut data = IX_CLAIM_WINNINGS.to_vec();
        data.extend_from_slice(&amount.to_le_bytes());
        let ix = Instruction {
            program_id: PM_AMM_ID,
            accounts: vec![
                AccountMeta::new(a.authority.key(), true),
                AccountMeta::new_readonly(a.pm_market.key(), false),
                AccountMeta::new_readonly(a.collateral_mint.key(), false),
                AccountMeta::new(a.yes_mint.key(), false),
                AccountMeta::new(a.no_mint.key(), false),
                AccountMeta::new(a.pm_vault.key(), false),
                AccountMeta::new(a.authority_yes.key(), false),
                AccountMeta::new(a.authority_no.key(), false),
                AccountMeta::new(a.reserve.key(), false),
                AccountMeta::new_readonly(a.token_program.key(), false),
            ],
            data,
        };
        invoke_signed(
            &ix,
            &[
                a.authority.to_account_info(),
                a.pm_market.to_account_info(),
                a.collateral_mint.to_account_info(),
                a.yes_mint.to_account_info(),
                a.no_mint.to_account_info(),
                a.pm_vault.to_account_info(),
                a.authority_yes.to_account_info(),
                a.authority_no.to_account_info(),
                a.reserve.to_account_info(),
                a.token_program.to_account_info(),
                a.pm_program.to_account_info(),
            ],
            &[&[AUTHORITY_SEED, &[a.config.authority_bump]]],
        )?;
        emit!(ReserveClaimed { pm_market: a.pm_market.key(), amount });
        Ok(())
    }

    /// Admin (devnet operations): move USDC out of the reserve.
    pub fn withdraw_reserve(ctx: Context<WithdrawReserve>, amount: u64) -> Result<()> {
        let a = &ctx.accounts;
        token::transfer_checked(
            CpiContext::new_with_signer(
                a.token_program.to_account_info(),
                TransferChecked {
                    from: a.reserve.to_account_info(),
                    mint: a.collateral_mint.to_account_info(),
                    to: a.to.to_account_info(),
                    authority: a.authority.to_account_info(),
                },
                &[&[AUTHORITY_SEED, &[a.config.authority_bump]]],
            ),
            amount,
            a.collateral_mint.decimals,
        )?;
        Ok(())
    }

    /// Keeper: commit a batch of odds (a hash over them) before the outcomes are known.
    pub fn seal_odds(ctx: Context<SealOdds>, index: u64, root: [u8; 32], count: u32, first_ts: i64, last_ts: i64) -> Result<()> {
        check_seal(index, ctx.accounts.config.seals, &root, count).map_err(|_| error!(HalleyError::BadSeal))?;
        require!(first_ts <= last_ts, HalleyError::BadSeal);
        let s = &mut ctx.accounts.seal;
        s.index = index;
        s.root = root;
        s.count = count;
        s.first_ts = first_ts;
        s.last_ts = last_ts;
        s.sealed_ts = Clock::get()?.unix_timestamp;
        s.keeper = ctx.accounts.keeper.key();
        ctx.accounts.config.seals += 1;
        emit!(OddsSealed { index, root, count });
        Ok(())
    }
}

fn read_price(acc: &UncheckedAccount) -> Result<PythPrice> {
    require_keys_eq!(*acc.owner, PYTH_RECEIVER_ID, HalleyError::BadPriceAccount);
    let data = acc.try_borrow_data()?;
    parse_price_update(&data).map_err(rule)
}

fn rule(e: RuleError) -> Error {
    match e {
        RuleError::BadPriceAccount => error!(HalleyError::BadPriceAccount),
        RuleError::NotFullyVerified => error!(HalleyError::NotFullyVerified),
        RuleError::WrongFeed => error!(HalleyError::WrongFeed),
        RuleError::WrongExponent => error!(HalleyError::WrongExponent),
        RuleError::NonPositivePrice => error!(HalleyError::NonPositivePrice),
        RuleError::ConfidenceTooWide => error!(HalleyError::ConfidenceTooWide),
        RuleError::StalePrice => error!(HalleyError::StalePrice),
        RuleError::OutsideWindow => error!(HalleyError::OutsideWindow),
        RuleError::NotCrossed => error!(HalleyError::NotCrossed),
        RuleError::AlreadyCrossed => error!(HalleyError::AlreadyCrossed),
        RuleError::TooCloseToBarrier => error!(HalleyError::TooCloseToBarrier),
        RuleError::BadDirection => error!(HalleyError::BadDirection),
        RuleError::BadDuration => error!(HalleyError::BadDuration),
        RuleError::BadBarrier => error!(HalleyError::BadBarrier),
        RuleError::TooEarly => error!(HalleyError::TooEarly),
        RuleError::AlreadySettled => error!(HalleyError::AlreadySettled),
    }
}

/* ---------------- accounts ---------------- */

#[account]
#[derive(InitSpace)]
pub struct Config {
    pub admin: Pubkey,
    pub keeper: Pubkey,
    pub collateral_mint: Pubkey,
    pub grace_secs: i64,
    pub paused: bool,
    pub markets: u64,
    pub touches: u64,
    pub payouts: u64,
    pub paid_out: u64,
    pub seals: u64,
    pub bump: u8,
    pub authority_bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Feed {
    pub feed_id: [u8; 32],
    pub symbol: [u8; 12],
    pub max_age_secs: u32,
    pub max_conf_bps: u16,
    pub active: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Touch {
    pub pm_market: Pubkey,
    pub market_id: u64,
    pub yes_mint: Pubkey,
    pub no_mint: Pubkey,
    pub feed_id: [u8; 32],
    pub barrier: i64,
    pub expo: i32,
    pub dir: u8,
    pub open_price: i64,
    pub open_bps: u16,
    pub start_ts: i64,
    pub end_ts: i64,
    pub touched: bool,
    pub touch_price: i64,
    pub touch_publish_ts: i64,
    pub touch_slot: u64,
    pub touched_by: Pubkey,
    pub outcome: u8,
    pub resolved_ts: i64,
    pub paid_at_touch: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Seal {
    pub index: u64,
    pub root: [u8; 32],
    pub count: u32,
    pub first_ts: i64,
    pub last_ts: i64,
    pub sealed_ts: i64,
    pub keeper: Pubkey,
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(init, payer = admin, space = 8 + Config::INIT_SPACE, seeds = [CONFIG_SEED], bump)]
    pub config: Account<'info, Config>,
    pub collateral_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminOnly<'info> {
    pub admin: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ HalleyError::Unauthorized)]
    pub config: Account<'info, Config>,
}

#[derive(Accounts)]
#[instruction(feed_id: [u8; 32])]
pub struct UpsertFeed<'info> {
    #[account(mut)]
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ HalleyError::Unauthorized)]
    pub config: Account<'info, Config>,
    #[account(init_if_needed, payer = admin, space = 8 + Feed::INIT_SPACE, seeds = [FEED_SEED, feed_id.as_ref()], bump)]
    pub feed: Account<'info, Feed>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct CreateTouchMarket<'info> {
    #[account(mut, address = config.keeper @ HalleyError::Unauthorized)]
    pub keeper: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [FEED_SEED, feed.feed_id.as_ref()], bump = feed.bump)]
    pub feed: Box<Account<'info, Feed>>,
    /// CHECK: owner and layout checked in `read_price`.
    pub price_update: UncheckedAccount<'info>,
    /// The pm-AMM market authority; system-owned PDA that pays the market's rent.
    #[account(mut, seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: SystemAccount<'info>,
    #[account(init, payer = keeper, space = 8 + Touch::INIT_SPACE, seeds = [TOUCH_SEED, pm_market.key().as_ref()], bump)]
    pub touch: Box<Account<'info, Touch>>,
    /// CHECK: address checked against the pm-AMM PDA for `market_id`; created by the pm-AMM.
    #[account(mut)]
    pub pm_market: UncheckedAccount<'info>,
    #[account(address = config.collateral_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    /// CHECK: created and checked by the pm-AMM.
    #[account(mut)]
    pub yes_mint: UncheckedAccount<'info>,
    /// CHECK: created and checked by the pm-AMM.
    #[account(mut)]
    pub no_mint: UncheckedAccount<'info>,
    /// CHECK: created and checked by the pm-AMM.
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    /// CHECK: created by the token metadata program through the pm-AMM.
    #[account(mut)]
    pub yes_metadata: UncheckedAccount<'info>,
    /// CHECK: created by the token metadata program through the pm-AMM.
    #[account(mut)]
    pub no_metadata: UncheckedAccount<'info>,
    /// CHECK: fixed address.
    #[account(address = TOKEN_METADATA_ID)]
    pub token_metadata_program: UncheckedAccount<'info>,
    /// CHECK: fixed address.
    #[account(address = PM_AMM_ID)]
    pub pm_program: UncheckedAccount<'info>,
    pub system_program: Program<'info, System>,
    pub token_program: Program<'info, Token>,
    pub rent: Sysvar<'info, Rent>,
}

#[derive(Accounts)]
pub struct RecordTouch<'info> {
    pub caller: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [FEED_SEED, touch.feed_id.as_ref()], bump = feed.bump)]
    pub feed: Box<Account<'info, Feed>>,
    #[account(mut, seeds = [TOUCH_SEED, touch.pm_market.as_ref()], bump = touch.bump)]
    pub touch: Box<Account<'info, Touch>>,
    /// CHECK: owner and layout checked in `read_price`.
    pub price_update: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct Resolve<'info> {
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [TOUCH_SEED, pm_market.key().as_ref()], bump = touch.bump)]
    pub touch: Box<Account<'info, Touch>>,
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: SystemAccount<'info>,
    /// CHECK: bound to `touch` by its seeds.
    #[account(mut)]
    pub pm_market: UncheckedAccount<'info>,
    /// CHECK: fixed address.
    #[account(address = PM_AMM_ID)]
    pub pm_program: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct PayAtTouch<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(mut, seeds = [TOUCH_SEED, touch.pm_market.as_ref()], bump = touch.bump)]
    pub touch: Box<Account<'info, Touch>>,
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: SystemAccount<'info>,
    #[account(address = config.collateral_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(address = touch.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    #[account(mut, token::mint = yes_mint, token::authority = user)]
    pub user_yes: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = user, associated_token::mint = yes_mint, associated_token::authority = authority)]
    pub authority_yes: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint)]
    pub user_collateral: Box<Account<'info, TokenAccount>>,
    #[account(mut, associated_token::mint = collateral_mint, associated_token::authority = authority)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct VaultClaim<'info> {
    #[account(mut)]
    pub caller: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [TOUCH_SEED, pm_market.key().as_ref()], bump = touch.bump)]
    pub touch: Box<Account<'info, Touch>>,
    #[account(mut, seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: SystemAccount<'info>,
    /// CHECK: bound to `touch` by its seeds.
    pub pm_market: UncheckedAccount<'info>,
    #[account(address = config.collateral_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = touch.yes_mint)]
    pub yes_mint: Box<Account<'info, Mint>>,
    #[account(mut, address = touch.no_mint)]
    pub no_mint: Box<Account<'info, Mint>>,
    /// CHECK: checked by the pm-AMM against the market.
    #[account(mut)]
    pub pm_vault: UncheckedAccount<'info>,
    #[account(mut, associated_token::mint = yes_mint, associated_token::authority = authority)]
    pub authority_yes: Box<Account<'info, TokenAccount>>,
    #[account(init_if_needed, payer = caller, associated_token::mint = no_mint, associated_token::authority = authority)]
    pub authority_no: Box<Account<'info, TokenAccount>>,
    #[account(mut, associated_token::mint = collateral_mint, associated_token::authority = authority)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    /// CHECK: fixed address.
    #[account(address = PM_AMM_ID)]
    pub pm_program: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub associated_token_program: Program<'info, AssociatedToken>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WithdrawReserve<'info> {
    pub admin: Signer<'info>,
    #[account(seeds = [CONFIG_SEED], bump = config.bump, has_one = admin @ HalleyError::Unauthorized)]
    pub config: Box<Account<'info, Config>>,
    #[account(seeds = [AUTHORITY_SEED], bump = config.authority_bump)]
    pub authority: SystemAccount<'info>,
    #[account(address = config.collateral_mint)]
    pub collateral_mint: Box<Account<'info, Mint>>,
    #[account(mut, associated_token::mint = collateral_mint, associated_token::authority = authority)]
    pub reserve: Box<Account<'info, TokenAccount>>,
    #[account(mut, token::mint = collateral_mint)]
    pub to: Box<Account<'info, TokenAccount>>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(index: u64)]
pub struct SealOdds<'info> {
    #[account(mut, address = config.keeper @ HalleyError::Unauthorized)]
    pub keeper: Signer<'info>,
    #[account(mut, seeds = [CONFIG_SEED], bump = config.bump)]
    pub config: Box<Account<'info, Config>>,
    #[account(init, payer = keeper, space = 8 + Seal::INIT_SPACE, seeds = [SEAL_SEED, index.to_le_bytes().as_ref()], bump)]
    pub seal: Box<Account<'info, Seal>>,
    pub system_program: Program<'info, System>,
}

/* ---------------- events ---------------- */

#[event]
pub struct MarketListed {
    pub pm_market: Pubkey,
    pub feed_id: [u8; 32],
    pub barrier: i64,
    pub expo: i32,
    pub dir: u8,
    pub open_price: i64,
    pub open_bps: u16,
    pub end_ts: i64,
}
#[event]
pub struct TouchRecorded {
    pub pm_market: Pubkey,
    pub price: i64,
    pub publish_time: i64,
    pub by: Pubkey,
}
#[event]
pub struct MarketResolved {
    pub pm_market: Pubkey,
    pub yes: bool,
    pub at: i64,
}
#[event]
pub struct PaidAtTouch {
    pub pm_market: Pubkey,
    pub user: Pubkey,
    pub amount: u64,
}
#[event]
pub struct ReserveClaimed {
    pub pm_market: Pubkey,
    pub amount: u64,
}
#[event]
pub struct OddsSealed {
    pub index: u64,
    pub root: [u8; 32],
    pub count: u32,
}

#[error_code]
pub enum HalleyError {
    #[msg("Not allowed")]
    Unauthorized,
    #[msg("Bad configuration value")]
    BadConfig,
    #[msg("Listing is paused")]
    Paused,
    #[msg("This feed is not active")]
    FeedInactive,
    #[msg("Market address does not match the pm-AMM PDA for this id")]
    WrongMarket,
    #[msg("Not a Pyth PriceUpdateV2 account")]
    BadPriceAccount,
    #[msg("Pyth update is not fully verified")]
    NotFullyVerified,
    #[msg("Pyth update is for another feed")]
    WrongFeed,
    #[msg("Pyth update uses another exponent")]
    WrongExponent,
    #[msg("Price is not positive")]
    NonPositivePrice,
    #[msg("Pyth confidence interval too wide")]
    ConfidenceTooWide,
    #[msg("Pyth price is too old")]
    StalePrice,
    #[msg("Pyth price is outside the market window")]
    OutsideWindow,
    #[msg("Price has not reached the line")]
    NotCrossed,
    #[msg("Price is already through the line")]
    AlreadyCrossed,
    #[msg("Price is too close to the line to list")]
    TooCloseToBarrier,
    #[msg("Direction must be 0 (below) or 1 (above)")]
    BadDirection,
    #[msg("Duration must be 5 minutes to 30 days")]
    BadDuration,
    #[msg("Line must be positive")]
    BadBarrier,
    #[msg("Too early to settle")]
    TooEarly,
    #[msg("Already settled")]
    AlreadySettled,
    #[msg("Touch already recorded")]
    AlreadyTouched,
    #[msg("No touch on record")]
    NotTouched,
    #[msg("Amount must be positive")]
    BadAmount,
    #[msg("Reserve cannot cover this payout")]
    ReserveEmpty,
    #[msg("Market did not resolve YES")]
    NotYes,
    #[msg("Seal must follow the last one and commit at least one odd")]
    BadSeal,
}
