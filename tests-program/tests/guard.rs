//! End-to-end tests of the Halley guard in LiteSVM, against the real pm-AMM and Metaplex token metadata programs
//! dumped from devnet (tests-program/fixtures, fetched by ci/program.sh).
//! Pyth prices are `PriceUpdateV2` accounts owned by the Pyth receiver, written the way the receiver writes them.
use anchor_lang::{InstructionData, ToAccountMetas};
use halley::logic::{DIR_ABOVE, DIR_BELOW, OUTCOME_NO, OUTCOME_YES, PRICE_UPDATE_V2_DISC};
use halley::{AUTHORITY_SEED, CONFIG_SEED, FEED_SEED, PM_AMM_ID, PYTH_RECEIVER_ID, SEAL_SEED, TOKEN_METADATA_ID, TOUCH_SEED};
use litesvm::LiteSVM;
use solana_sdk::{
    account::Account,
    clock::Clock,
    instruction::{AccountMeta, Instruction},
    program_pack::Pack,
    pubkey::Pubkey,
    signature::{Keypair, Signer},
    system_instruction, system_program, sysvar,
    transaction::Transaction,
};
use std::path::PathBuf;

const FEED_ID: [u8; 32] = [0xef; 32];
const DAO: Pubkey = solana_sdk::pubkey!("4qXyczAr5DuBVaHUwmZT5Xt6hgQ6RwqBYcFGtrv8QEph");
const T0: i64 = 1_800_000_000;
const USDC: u64 = 1_000_000;

struct Env {
    svm: LiteSVM,
    admin: Keypair,
    keeper: Keypair,
    mint: Pubkey,
    price: Pubkey,
    next_id: u64,
}

fn fixture(name: &str) -> Vec<u8> {
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("fixtures").join(name);
    std::fs::read(&p).unwrap_or_else(|_| panic!("missing fixture {p:?}: run the CI dump step"))
}
fn program_so() -> Vec<u8> {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/deploy/halley.so");
    std::fs::read(&root).expect("build the program first: cargo build-sbf")
}
fn pda(seeds: &[&[u8]], program: &Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, program).0
}
fn ata(owner: &Pubkey, mint: &Pubkey) -> Pubkey {
    spl_associated_token_account::get_associated_token_address(owner, mint)
}
fn config() -> Pubkey {
    pda(&[CONFIG_SEED], &halley::ID)
}
fn authority() -> Pubkey {
    pda(&[AUTHORITY_SEED], &halley::ID)
}
fn feed() -> Pubkey {
    pda(&[FEED_SEED, &FEED_ID], &halley::ID)
}
fn pm_market(id: u64) -> Pubkey {
    pda(&[b"market", &id.to_le_bytes()], &PM_AMM_ID)
}
fn touch(m: &Pubkey) -> Pubkey {
    pda(&[TOUCH_SEED, m.as_ref()], &halley::ID)
}
fn yes_mint(m: &Pubkey) -> Pubkey {
    pda(&[b"yes_mint", m.as_ref()], &PM_AMM_ID)
}
fn no_mint(m: &Pubkey) -> Pubkey {
    pda(&[b"no_mint", m.as_ref()], &PM_AMM_ID)
}
fn pm_vault(m: &Pubkey) -> Pubkey {
    pda(&[b"vault", m.as_ref()], &PM_AMM_ID)
}
fn metadata(mint: &Pubkey) -> Pubkey {
    pda(&[b"metadata", TOKEN_METADATA_ID.as_ref(), mint.as_ref()], &TOKEN_METADATA_ID)
}

fn price_data(price: i64, conf: u64, publish_time: i64, full: bool) -> Vec<u8> {
    let mut d = PRICE_UPDATE_V2_DISC.to_vec();
    d.extend_from_slice(&[3u8; 32]);
    if full { d.push(1) } else { d.extend_from_slice(&[0, 5]) }
    d.extend_from_slice(&FEED_ID);
    d.extend_from_slice(&price.to_le_bytes());
    d.extend_from_slice(&conf.to_le_bytes());
    d.extend_from_slice(&(-8i32).to_le_bytes());
    d.extend_from_slice(&publish_time.to_le_bytes());
    d.extend_from_slice(&(publish_time - 1).to_le_bytes());
    d.extend_from_slice(&price.to_le_bytes());
    d.extend_from_slice(&conf.to_le_bytes());
    d.extend_from_slice(&1u64.to_le_bytes());
    d.resize(134, 0);
    d
}

impl Env {
    fn new() -> Env {
        let mut svm = LiteSVM::new();
        svm.add_program(halley::ID, &program_so());
        svm.add_program(PM_AMM_ID, &fixture("pm_amm.so"));
        svm.add_program(TOKEN_METADATA_ID, &fixture("mpl_token_metadata.so"));
        let admin = Keypair::new();
        let keeper = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();
        svm.airdrop(&keeper.pubkey(), 100_000_000_000).unwrap();
        let mut e = Env { svm, admin, keeper, mint: Pubkey::default(), price: Pubkey::new_unique(), next_id: 7_000 };
        e.set_time(T0);
        e.mint = e.create_mint();
        e.set_price(60 * 100_000_000, 2_000_000, T0, true);
        // the authority PDA pays market rent
        let fund = system_instruction::transfer(&e.admin.pubkey(), &authority(), 5_000_000_000);
        e.send(&[fund], &[]).unwrap();
        e
    }
    fn set_time(&mut self, t: i64) {
        let mut c: Clock = self.svm.get_sysvar();
        c.unix_timestamp = t;
        c.slot += 10;
        self.svm.set_sysvar(&c);
    }
    fn set_price(&mut self, price: i64, conf: u64, publish_time: i64, full: bool) {
        let acc = Account { lamports: 10_000_000, data: price_data(price, conf, publish_time, full), owner: PYTH_RECEIVER_ID, executable: false, rent_epoch: 0 };
        self.svm.set_account(self.price, acc).unwrap();
    }
    fn send(&mut self, ixs: &[Instruction], extra: &[&Keypair]) -> Result<(), String> {
        let mut signers: Vec<&Keypair> = vec![&self.admin];
        signers.extend_from_slice(extra);
        let mut all = vec![solana_sdk::compute_budget::ComputeBudgetInstruction::set_compute_unit_limit(1_400_000)];
        all.extend_from_slice(ixs);
        let tx = Transaction::new_signed_with_payer(&all, Some(&self.admin.pubkey()), &signers, self.svm.latest_blockhash());
        let r = self.svm.send_transaction(tx).map(|_| ()).map_err(|e| format!("{:?} {:?}", e.err, e.meta.logs));
        self.svm.expire_blockhash();
        r
    }
    fn create_mint(&mut self) -> Pubkey {
        let m = Keypair::new();
        let rent = self.svm.minimum_balance_for_rent_exemption(spl_token::state::Mint::LEN);
        let ixs = [
            system_instruction::create_account(&self.admin.pubkey(), &m.pubkey(), rent, spl_token::state::Mint::LEN as u64, &spl_token::ID),
            spl_token::instruction::initialize_mint2(&spl_token::ID, &m.pubkey(), &self.admin.pubkey(), None, 6).unwrap(),
        ];
        self.send(&ixs, &[&m]).unwrap();
        m.pubkey()
    }
    fn ensure_ata(&mut self, owner: &Pubkey, mint: &Pubkey) -> Pubkey {
        let ix = spl_associated_token_account::instruction::create_associated_token_account_idempotent(&self.admin.pubkey(), owner, mint, &spl_token::ID);
        self.send(&[ix], &[]).unwrap();
        ata(owner, mint)
    }
    fn mint_to(&mut self, owner: &Pubkey, amount: u64) -> Pubkey {
        let mint = self.mint;
        let a = self.ensure_ata(owner, &mint);
        let ix = spl_token::instruction::mint_to(&spl_token::ID, &mint, &a, &self.admin.pubkey(), &[], amount).unwrap();
        self.send(&[ix], &[]).unwrap();
        a
    }
    fn balance(&self, a: &Pubkey) -> u64 {
        self.svm.get_account(a).map(|x| spl_token::state::Account::unpack(&x.data).unwrap().amount).unwrap_or(0)
    }
    fn touch_state(&self, m: &Pubkey) -> halley::Touch {
        let a = self.svm.get_account(&touch(m)).unwrap();
        anchor_lang::AccountDeserialize::try_deserialize(&mut a.data.as_slice()).unwrap()
    }
    fn config_state(&self) -> halley::Config {
        let a = self.svm.get_account(&config()).unwrap();
        anchor_lang::AccountDeserialize::try_deserialize(&mut a.data.as_slice()).unwrap()
    }

    fn initialize(&mut self) {
        let ix = Instruction {
            program_id: halley::ID,
            accounts: halley::accounts::Initialize { admin: self.admin.pubkey(), config: config(), collateral_mint: self.mint, system_program: system_program::ID }.to_account_metas(None),
            data: halley::instruction::Initialize { keeper: self.keeper.pubkey(), grace_secs: 600 }.data(),
        };
        self.send(&[ix], &[]).unwrap();
        let ix = Instruction {
            program_id: halley::ID,
            accounts: halley::accounts::UpsertFeed { admin: self.admin.pubkey(), config: config(), feed: feed(), system_program: system_program::ID }.to_account_metas(None),
            data: halley::instruction::UpsertFeed { feed_id: FEED_ID, symbol: "SOL".into(), max_age_secs: 60, max_conf_bps: 100, active: true }.data(),
        };
        self.send(&[ix], &[]).unwrap();
        let auth = authority();
        let mint = self.mint;
        self.ensure_ata(&auth, &mint);
        self.ensure_ata(&DAO, &mint);
    }

    fn create_ix(&self, signer: &Pubkey, id: u64, end_ts: i64, barrier: i64, dir: u8) -> Instruction {
        let m = pm_market(id);
        Instruction {
            program_id: halley::ID,
            accounts: halley::accounts::CreateTouchMarket {
                keeper: *signer,
                config: config(),
                feed: feed(),
                price_update: self.price,
                authority: authority(),
                touch: touch(&m),
                pm_market: m,
                collateral_mint: self.mint,
                yes_mint: yes_mint(&m),
                no_mint: no_mint(&m),
                pm_vault: pm_vault(&m),
                yes_metadata: metadata(&yes_mint(&m)),
                no_metadata: metadata(&no_mint(&m)),
                token_metadata_program: TOKEN_METADATA_ID,
                pm_program: PM_AMM_ID,
                system_program: system_program::ID,
                token_program: spl_token::ID,
                rent: sysvar::rent::ID,
            }
            .to_account_metas(None),
            data: halley::instruction::CreateTouchMarket { market_id: id, end_ts, name: format!("SOL touches {barrier}"), initial_price_bps: 2_000, barrier, dir }.data(),
        }
    }
    fn create(&mut self, barrier_usd: i64, dir: u8, secs: i64) -> Result<Pubkey, String> {
        self.next_id += 1;
        let id = self.next_id;
        let now: Clock = self.svm.get_sysvar();
        let ix = self.create_ix(&self.keeper.pubkey(), id, now.unix_timestamp + secs, barrier_usd * 100_000_000, dir);
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &[&k])?;
        Ok(pm_market(id))
    }
    fn record(&mut self, m: &Pubkey) -> Result<(), String> {
        let caller = Keypair::new();
        self.svm.airdrop(&caller.pubkey(), 1_000_000_000).unwrap();
        let ix = Instruction {
            program_id: halley::ID,
            accounts: halley::accounts::RecordTouch { caller: caller.pubkey(), config: config(), feed: feed(), touch: touch(m), price_update: self.price }.to_account_metas(None),
            data: halley::instruction::RecordTouch {}.data(),
        };
        self.send(&[ix], &[&caller])
    }
    fn resolve(&mut self, m: &Pubkey) -> Result<(), String> {
        let ix = Instruction {
            program_id: halley::ID,
            accounts: halley::accounts::Resolve { config: config(), touch: touch(m), authority: authority(), pm_market: *m, pm_program: PM_AMM_ID }.to_account_metas(None),
            data: halley::instruction::Resolve {}.data(),
        };
        self.send(&[ix], &[])
    }
    fn market_resolved(&self, m: &Pubkey) -> (bool, u8) {
        // pm-AMM Market: disc(8) authority(32) market_id(8) collateral_mint(32) yes_mint(32) no_mint(32) vault(32)
        // start_ts(8) end_ts(8) l_zero(16) reserve_yes(16) reserve_no(16) last_accrual_ts(8) cum_yes(16) cum_no(16)
        // total_yes(8) total_no(8) total_lp_shares(16) resolved(1) winning_side(1)
        let d = self.svm.get_account(m).unwrap().data;
        let o = 8 + 32 + 8 + 32 * 4 + 8 + 8 + 16 * 3 + 8 + 16 * 2 + 8 + 8 + 16;
        (d[o] != 0, d[o + 1])
    }
    /// Deposits liquidity from the admin and buys YES for `user` with `usdc` (raw units).
    fn buy_yes(&mut self, m: &Pubkey, user: &Keypair, usdc: u64) -> u64 {
        let mint = self.mint;
        let admin = self.admin.pubkey();
        let src = self.mint_to(&admin, 500 * USDC);
        let lp = pda(&[b"lp", m.as_ref(), admin.as_ref()], &PM_AMM_ID);
        let mut data = vec![245, 99, 59, 25, 151, 71, 233, 249];
        data.extend_from_slice(&(200 * USDC).to_le_bytes());
        let dep = Instruction {
            program_id: PM_AMM_ID,
            accounts: vec![
                AccountMeta::new(admin, true),
                AccountMeta::new(*m, false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new(pm_vault(m), false),
                AccountMeta::new(src, false),
                AccountMeta::new(lp, false),
                AccountMeta::new_readonly(system_program::ID, false),
                AccountMeta::new_readonly(spl_token::ID, false),
            ],
            data,
        };
        self.send(&[dep], &[]).unwrap();
        self.svm.airdrop(&user.pubkey(), 2_000_000_000).unwrap();
        let uc = self.mint_to(&user.pubkey(), usdc);
        let uy = self.ensure_ata(&user.pubkey(), &yes_mint(m));
        let un = self.ensure_ata(&user.pubkey(), &no_mint(m));
        let mut data = vec![248, 198, 158, 145, 225, 117, 135, 200, 0]; // UsdcToYes
        data.extend_from_slice(&usdc.to_le_bytes());
        data.extend_from_slice(&0u64.to_le_bytes());
        let swap = Instruction {
            program_id: PM_AMM_ID,
            accounts: vec![
                AccountMeta::new(user.pubkey(), true),
                AccountMeta::new(*m, false),
                AccountMeta::new_readonly(mint, false),
                AccountMeta::new(yes_mint(m), false),
                AccountMeta::new(no_mint(m), false),
                AccountMeta::new(pm_vault(m), false),
                AccountMeta::new(uc, false),
                AccountMeta::new(uy, false),
                AccountMeta::new(un, false),
                AccountMeta::new(ata(&DAO, &mint), false),
                AccountMeta::new(ata(&authority(), &mint), false),
                AccountMeta::new_readonly(spl_token::ID, false),
            ],
            data,
        };
        let u = user.insecure_clone();
        self.send(&[swap], &[&u]).unwrap();
        self.balance(&uy)
    }
    fn pay_ix(&self, m: &Pubkey, user: &Pubkey, amount: u64) -> Instruction {
        Instruction {
            program_id: halley::ID,
            accounts: halley::accounts::PayAtTouch {
                user: *user,
                config: config(),
                touch: touch(m),
                authority: authority(),
                collateral_mint: self.mint,
                yes_mint: yes_mint(m),
                user_yes: ata(user, &yes_mint(m)),
                authority_yes: ata(&authority(), &yes_mint(m)),
                user_collateral: ata(user, &self.mint),
                reserve: ata(&authority(), &self.mint),
                token_program: spl_token::ID,
                associated_token_program: spl_associated_token_account::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: halley::instruction::PayAtTouch { amount }.data(),
        }
    }
    fn claim_ix(&self, m: &Pubkey) -> Instruction {
        Instruction {
            program_id: halley::ID,
            accounts: halley::accounts::VaultClaim {
                caller: self.admin.pubkey(),
                config: config(),
                touch: touch(m),
                authority: authority(),
                pm_market: *m,
                collateral_mint: self.mint,
                yes_mint: yes_mint(m),
                no_mint: no_mint(m),
                pm_vault: pm_vault(m),
                authority_yes: ata(&authority(), &yes_mint(m)),
                authority_no: ata(&authority(), &no_mint(m)),
                reserve: ata(&authority(), &self.mint),
                pm_program: PM_AMM_ID,
                token_program: spl_token::ID,
                associated_token_program: spl_associated_token_account::ID,
                system_program: system_program::ID,
            }
            .to_account_metas(None),
            data: halley::instruction::VaultClaim {}.data(),
        }
    }
    fn seal(&mut self, index: u64, root: [u8; 32], count: u32) -> Result<(), String> {
        let ix = Instruction {
            program_id: halley::ID,
            accounts: halley::accounts::SealOdds { keeper: self.keeper.pubkey(), config: config(), seal: pda(&[SEAL_SEED, &index.to_le_bytes()], &halley::ID), system_program: system_program::ID }.to_account_metas(None),
            data: halley::instruction::SealOdds { index, root, count, first_ts: T0, last_ts: T0 + 10 }.data(),
        };
        let k = self.keeper.insecure_clone();
        self.send(&[ix], &[&k])
    }
}

fn expect_err<T: std::fmt::Debug>(r: Result<T, String>, want: &str) {
    match r {
        Ok(v) => panic!("expected {want}, got Ok({v:?})"),
        Err(e) => assert!(e.contains(want), "expected {want}, got {e}"),
    }
}

fn ready() -> Env {
    let mut e = Env::new();
    e.initialize();
    e
}

#[test]
fn lists_a_market_with_the_pda_as_resolver() {
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 86_400).unwrap();
    let d = e.svm.get_account(&m).unwrap().data;
    assert_eq!(&d[8..40], authority().as_ref(), "pm-AMM authority must be the program PDA");
    let t = e.touch_state(&m);
    assert_eq!(t.barrier, 50 * 100_000_000);
    assert_eq!(t.open_price, 60 * 100_000_000);
    assert_eq!(t.open_bps, 2_000);
    assert!(!t.touched);
    assert_eq!(e.config_state().markets, 1);
}

#[test]
fn only_the_keeper_lists() {
    let mut e = ready();
    let stranger = Keypair::new();
    e.svm.airdrop(&stranger.pubkey(), 10_000_000_000).unwrap();
    let ix = e.create_ix(&stranger.pubkey(), 1, T0 + 86_400, 50 * 100_000_000, DIR_BELOW);
    expect_err(e.send(&[ix], &[&stranger]), "Unauthorized");
    assert!(e.svm.get_account(&pm_market(1)).is_none());
}

#[test]
fn refuses_to_list_through_the_line() {
    let mut e = ready();
    expect_err(e.create(61, DIR_BELOW, 86_400), "AlreadyCrossed");
    expect_err(e.create(59, DIR_ABOVE, 86_400), "AlreadyCrossed");
}

#[test]
fn refuses_stale_or_partial_prices() {
    let mut e = ready();
    e.set_time(T0 + 120);
    expect_err(e.create(50, DIR_BELOW, 86_400), "StalePrice");
    e.set_price(60 * 100_000_000, 2_000_000, T0 + 120, false);
    expect_err(e.create(50, DIR_BELOW, 86_400), "NotFullyVerified");
}

#[test]
fn refuses_a_fake_price_account() {
    let mut e = ready();
    let fake = Account { lamports: 10_000_000, data: price_data(60 * 100_000_000, 1, T0, true), owner: Pubkey::new_unique(), executable: false, rent_epoch: 0 };
    e.svm.set_account(e.price, fake).unwrap();
    expect_err(e.create(50, DIR_BELOW, 86_400), "BadPriceAccount");
}

#[test]
fn refuses_wide_confidence() {
    let mut e = ready();
    e.set_price(60 * 100_000_000, 7 * 100_000_000, T0, true);
    expect_err(e.create(50, DIR_BELOW, 86_400), "ConfidenceTooWide");
}

#[test]
fn records_a_touch_from_anyone() {
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 86_400).unwrap();
    e.set_time(T0 + 3_600);
    e.set_price(55 * 100_000_000, 1_000_000, T0 + 3_600, true);
    expect_err(e.record(&m), "NotCrossed");
    e.set_price(4_990_000_000, 1_000_000, T0 + 3_601, true);
    e.record(&m).unwrap();
    let t = e.touch_state(&m);
    assert!(t.touched);
    assert_eq!(t.touch_price, 4_990_000_000);
    assert_eq!(t.touch_publish_ts, T0 + 3_601);
    expect_err(e.record(&m), "AlreadyTouched");
}

#[test]
fn ignores_touches_outside_the_window() {
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 3_600).unwrap();
    e.set_time(T0 + 4_000);
    e.set_price(40 * 100_000_000, 1_000_000, T0 + 3_700, true);
    expect_err(e.record(&m), "OutsideWindow");
}

#[test]
fn resolves_yes_after_a_touch() {
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 3_600).unwrap();
    e.set_price(49 * 100_000_000, 1_000_000, T0 + 100, true);
    e.set_time(T0 + 100);
    e.record(&m).unwrap();
    expect_err(e.resolve(&m), "TooEarly");
    e.set_time(T0 + 3_600);
    e.resolve(&m).unwrap();
    assert_eq!(e.touch_state(&m).outcome, OUTCOME_YES);
    assert_eq!(e.market_resolved(&m), (true, 1));
    expect_err(e.resolve(&m), "AlreadySettled");
}

#[test]
fn resolves_no_only_after_grace() {
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 3_600).unwrap();
    e.set_time(T0 + 3_600 + 599);
    expect_err(e.resolve(&m), "TooEarly");
    e.set_time(T0 + 3_600 + 600);
    e.resolve(&m).unwrap();
    assert_eq!(e.touch_state(&m).outcome, OUTCOME_NO);
    assert_eq!(e.market_resolved(&m), (true, 2));
}

#[test]
fn above_markets_work_too() {
    let mut e = ready();
    let m = e.create(70, DIR_ABOVE, 3_600).unwrap();
    e.set_time(T0 + 50);
    e.set_price(7_050_000_000, 1_000_000, T0 + 50, true);
    e.record(&m).unwrap();
    e.set_time(T0 + 3_600);
    e.resolve(&m).unwrap();
    assert_eq!(e.touch_state(&m).outcome, OUTCOME_YES);
}

#[test]
fn pays_at_the_touch_and_claims_at_expiry() {
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 3_600).unwrap();
    let user = Keypair::new();
    let yes = e.buy_yes(&m, &user, 10 * USDC);
    assert!(yes > 0);
    let reserve = ata(&authority(), &e.mint);
    let fees = e.balance(&reserve);
    assert!(fees > 0, "creator half of the swap fee lands in the reserve");
    let auth = authority();
    e.mint_to(&auth, 100 * USDC);

    // before the touch: refused
    let ix = e.pay_ix(&m, &user.pubkey(), yes);
    let u = user.insecure_clone();
    expect_err(e.send(&[ix], &[&u]), "NotTouched");

    e.set_time(T0 + 200);
    e.set_price(4_900_000_000, 1_000_000, T0 + 200, true);
    e.record(&m).unwrap();
    let before = e.balance(&ata(&user.pubkey(), &e.mint));
    let ix = e.pay_ix(&m, &user.pubkey(), yes);
    e.send(&[ix], &[&u]).unwrap();
    assert_eq!(e.balance(&ata(&user.pubkey(), &e.mint)) - before, yes, "1 USDC per YES, at the touch");
    assert_eq!(e.touch_state(&m).paid_at_touch, yes);
    assert_eq!(e.config_state().paid_out, yes);

    let after_pay = e.balance(&reserve);
    e.set_time(T0 + 3_600);
    e.resolve(&m).unwrap();
    let ix = e.claim_ix(&m);
    e.send(&[ix], &[]).unwrap();
    assert_eq!(e.balance(&reserve) - after_pay, yes, "reserve gets its YES paid back at expiry");
}

#[test]
fn reserve_cannot_overpay() {
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 3_600).unwrap();
    let user = Keypair::new();
    let yes = e.buy_yes(&m, &user, 30 * USDC);
    e.set_time(T0 + 10);
    e.set_price(4_000_000_000, 1_000_000, T0 + 10, true);
    e.record(&m).unwrap();
    let ix = e.pay_ix(&m, &user.pubkey(), yes);
    let u = user.insecure_clone();
    expect_err(e.send(&[ix], &[&u]), "ReserveEmpty");
}

#[test]
fn claim_needs_a_yes() {
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 3_600).unwrap();
    e.set_time(T0 + 4_300);
    e.resolve(&m).unwrap();
    let auth = authority();
    let ym = yes_mint(&m);
    e.ensure_ata(&auth, &ym);
    let ix = e.claim_ix(&m);
    expect_err(e.send(&[ix], &[]), "NotYes");
}

#[test]
fn seals_odds_in_order() {
    let mut e = ready();
    e.seal(0, [1; 32], 50).unwrap();
    e.seal(1, [2; 32], 49).unwrap();
    assert!(e.seal(3, [3; 32], 1).unwrap_err().contains("BadSeal"));
    assert!(e.seal(2, [0; 32], 1).unwrap_err().contains("BadSeal"));
    assert_eq!(e.config_state().seals, 2);
}

#[test]
fn paused_config_stops_listing() {
    let mut e = ready();
    let k = e.keeper.pubkey();
    let ix = Instruction {
        program_id: halley::ID,
        accounts: halley::accounts::AdminOnly { admin: e.admin.pubkey(), config: config() }.to_account_metas(None),
        data: halley::instruction::SetConfig { keeper: k, grace_secs: 600, paused: true }.data(),
    };
    e.send(&[ix], &[]).unwrap();
    expect_err(e.create(50, DIR_BELOW, 86_400), "Paused");
}

fn set_config_ix(admin: &Pubkey, keeper: Pubkey, grace_secs: i64, paused: bool) -> Instruction {
    Instruction {
        program_id: halley::ID,
        accounts: halley::accounts::AdminOnly { admin: *admin, config: config() }.to_account_metas(None),
        data: halley::instruction::SetConfig { keeper, grace_secs, paused }.data(),
    }
}

fn feed_ix(admin: &Pubkey, symbol: &str, max_age_secs: u32, active: bool) -> Instruction {
    Instruction {
        program_id: halley::ID,
        accounts: halley::accounts::UpsertFeed { admin: *admin, config: config(), feed: feed(), system_program: system_program::ID }.to_account_metas(None),
        data: halley::instruction::UpsertFeed { feed_id: FEED_ID, symbol: symbol.into(), max_age_secs, max_conf_bps: 100, active }.data(),
    }
}

fn stranger(e: &mut Env) -> Keypair {
    let s = Keypair::new();
    e.svm.airdrop(&s.pubkey(), 1_000_000_000).unwrap();
    s
}

#[test]
fn only_the_admin_changes_config() {
    let mut e = ready();
    let s = stranger(&mut e);
    let k = e.keeper.pubkey();
    expect_err(e.send(&[set_config_ix(&s.pubkey(), k, 600, true)], &[&s]), "Unauthorized");
    let a = e.admin.pubkey();
    expect_err(e.send(&[set_config_ix(&a, k, 30, false)], &[]), "BadConfig");
    expect_err(e.send(&[set_config_ix(&a, k, 86_401, false)], &[]), "BadConfig");
    e.send(&[set_config_ix(&a, k, 900, false)], &[]).unwrap();
    assert_eq!(e.config_state().grace_secs, 900);
}

#[test]
fn only_the_admin_registers_feeds() {
    let mut e = ready();
    let s = stranger(&mut e);
    expect_err(e.send(&[feed_ix(&s.pubkey(), "SOL", 60, true)], &[&s]), "Unauthorized");
    let a = e.admin.pubkey();
    expect_err(e.send(&[feed_ix(&a, "", 60, true)], &[]), "BadConfig");
    expect_err(e.send(&[feed_ix(&a, "SOL", 2, true)], &[]), "BadConfig");
}

#[test]
fn inactive_feed_refuses_listing() {
    let mut e = ready();
    let a = e.admin.pubkey();
    e.send(&[feed_ix(&a, "SOL", 60, false)], &[]).unwrap();
    expect_err(e.create(50, DIR_BELOW, 86_400), "FeedInactive");
    e.send(&[feed_ix(&a, "SOL", 60, true)], &[]).unwrap();
    e.create(50, DIR_BELOW, 86_400).unwrap();
}

#[test]
fn a_touch_counts_at_the_price_time_not_the_arrival_time() {
    // a touch is evidence about the moment Pyth published the price: it may be brought later, as long as
    // that moment is inside the market's window and the update is fully verified
    let mut e = ready();
    let m = e.create(50, DIR_BELOW, 86_400).unwrap();
    e.set_time(T0 + 5_000);
    e.set_price(40 * 100_000_000, 1_000_000, T0 + 900, false);
    expect_err(e.record(&m), "NotFullyVerified");
    assert!(!e.touch_state(&m).touched);
    e.set_price(40 * 100_000_000, 1_000_000, T0 + 900, true);
    e.record(&m).unwrap();
    assert_eq!(e.touch_state(&m).touch_publish_ts, T0 + 900);
}

#[test]
fn a_new_keeper_replaces_the_old_one() {
    let mut e = ready();
    let next = stranger(&mut e);
    let a = e.admin.pubkey();
    e.send(&[set_config_ix(&a, next.pubkey(), 600, false)], &[]).unwrap();
    expect_err(e.create(50, DIR_BELOW, 86_400), "Unauthorized");
    e.next_id += 1;
    let ix = e.create_ix(&next.pubkey(), e.next_id, T0 + 86_400, 50 * 100_000_000, DIR_BELOW);
    e.send(&[ix], &[&next]).unwrap();
    assert_eq!(e.config_state().markets, 1);
}

#[test]
fn only_the_keeper_seals() {
    let mut e = ready();
    let s = stranger(&mut e);
    let ix = Instruction {
        program_id: halley::ID,
        accounts: halley::accounts::SealOdds { keeper: s.pubkey(), config: config(), seal: pda(&[SEAL_SEED, &0u64.to_le_bytes()], &halley::ID), system_program: system_program::ID }.to_account_metas(None),
        data: halley::instruction::SealOdds { index: 0, root: [9; 32], count: 3, first_ts: T0, last_ts: T0 }.data(),
    };
    expect_err(e.send(&[ix], &[&s]), "Unauthorized");
    assert_eq!(e.config_state().seals, 0);
}

#[test]
fn seal_times_must_be_in_order() {
    let mut e = ready();
    let k = e.keeper.insecure_clone();
    let ix = Instruction {
        program_id: halley::ID,
        accounts: halley::accounts::SealOdds { keeper: k.pubkey(), config: config(), seal: pda(&[SEAL_SEED, &0u64.to_le_bytes()], &halley::ID), system_program: system_program::ID }.to_account_metas(None),
        data: halley::instruction::SealOdds { index: 0, root: [9; 32], count: 3, first_ts: T0 + 10, last_ts: T0 }.data(),
    };
    expect_err(e.send(&[ix], &[&k]), "BadSeal");
}

#[test]
fn only_the_admin_withdraws_the_reserve() {
    let mut e = ready();
    let auth = authority();
    let reserve = e.mint_to(&auth, 40 * USDC);
    let s = stranger(&mut e);
    let mint = e.mint;
    let to = e.ensure_ata(&s.pubkey(), &mint);
    let ix = |admin: Pubkey, amount: u64, e: &Env| Instruction {
        program_id: halley::ID,
        accounts: halley::accounts::WithdrawReserve { admin, config: config(), authority: authority(), collateral_mint: e.mint, reserve, to, token_program: spl_token::ID }.to_account_metas(None),
        data: halley::instruction::WithdrawReserve { amount }.data(),
    };
    let bad = ix(s.pubkey(), 5 * USDC, &e);
    expect_err(e.send(&[bad], &[&s]), "Unauthorized");
    let ok = ix(e.admin.pubkey(), 15 * USDC, &e);
    e.send(&[ok], &[]).unwrap();
    assert_eq!(e.balance(&to), 15 * USDC);
    assert_eq!(e.balance(&reserve), 25 * USDC);
}
