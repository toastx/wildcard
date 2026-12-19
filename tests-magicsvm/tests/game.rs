//! Rounds end to end on MagicSVM: buy, play, settle, and the automatic payout.
//!
//! Runs against `target/deploy/deal.so`. Without it every test prints SKIPPED
//! and returns, since the SBF build is a separate toolchain.
//!
//! The operator is a fresh keypair that never holds lamports. It pays for and
//! signs every ER transaction, including the VRF request.

use {
    anchor_lang::{
        prelude::Pubkey, system_program, AccountDeserialize, Id, InstructionData, ToAccountMetas,
    },
    deal::{
        accounts, instruction, Ledger, Payout, Phase, Seat, Vault, ESCROW_INDEX, LEDGER_SEED,
        ROUNDS_PER_DELEGATION, SEAT_FEE_LAMPORTS, SEAT_SEED, VAULT_SEED,
    },
    ephemeral_rollups_sdk::{
        anchor::{DelegationProgram, MagicProgram},
        consts::MAGIC_CONTEXT_ID,
        pda::{
            delegate_buffer_pda_from_delegated_account_and_owner_program,
            delegation_metadata_pda_from_delegated_account,
            delegation_record_pda_from_delegated_account, ephemeral_balance_pda_from_payer,
            magic_fee_vault_pda_from_validator,
        },
        vrf::consts::{DEFAULT_EPHEMERAL_QUEUE, VRF_PROGRAM_ID},
    },
    magicsvm::{MagicSVM, TransactionTarget},
    solana_address::Address,
    solana_instruction::{error::InstructionError, AccountMeta, Instruction},
    solana_keypair::Keypair,
    solana_message::Message,
    solana_signer::Signer,
    solana_system_interface::instruction as system_instruction,
    solana_transaction::Transaction,
    solana_transaction_error::TransactionError,
    std::path::PathBuf,
};

use TransactionTarget::{Base, Ephemeral};

const TOKEN_PROGRAM: Pubkey = anchor_spl::token::ID;
const ATA_PROGRAM: Pubkey = anchor_spl::associated_token::ID;
const SLOT_HASHES: Pubkey = Pubkey::from_str_const("SysvarS1otHashes111111111111111111111111111");
const USDC: u64 = 1_000_000;
const ERROR_BASE: u32 = 6000;
const PLAYER_BOX_LOCKED: u32 = ERROR_BASE + 2;
const BOX_CHOSEN: u32 = ERROR_BASE + 3;
const WRONG_PHASE: u32 = ERROR_BASE + 4;
const STALE_CALLBACK: u32 = ERROR_BASE + 5;
const ROUND_IN_PROGRESS: u32 = ERROR_BASE + 8;
const ROUND_NOT_BOUGHT: u32 = ERROR_BASE + 9;
const ALREADY_PAID: u32 = ERROR_BASE + 10;
const UNAUTHORIZED: u32 = ERROR_BASE + 12;
const ANCHOR_HAS_ONE: u32 = 2001;
/// Position of USDC among the vault's assets.
const USDC_ASSET: usize = 7;
const DEAL_UNITS: u64 = 1_360_000; // 80% of the average of slots 3..=7, 136 cents

fn addr(p: Pubkey) -> Address {
    Address::new_from_array(p.to_bytes())
}

fn key(k: &Keypair) -> Pubkey {
    Pubkey::new_from_array(k.pubkey().to_bytes())
}

fn ix(data: impl InstructionData, accounts: impl ToAccountMetas) -> Instruction {
    Instruction {
        program_id: addr(deal::ID),
        accounts: accounts
            .to_account_metas(None)
            .into_iter()
            .map(|m| AccountMeta {
                pubkey: addr(m.pubkey),
                is_signer: m.is_signer,
                is_writable: m.is_writable,
            })
            .collect(),
        data: data.data(),
    }
}

fn ata(owner: Pubkey, mint: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[owner.as_ref(), TOKEN_PROGRAM.as_ref(), mint.as_ref()], &ATA_PROGRAM).0
}

fn seat_pda(player: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[SEAT_SEED, player.as_ref()], &deal::ID).0
}

fn ledger_pda(player: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[LEDGER_SEED, player.as_ref()], &deal::ID).0
}

fn escrow_pda(player: Pubkey) -> Pubkey {
    ephemeral_balance_pda_from_payer(&seat_pda(player), ESCROW_INDEX)
}

fn vault_pda() -> Pubkey {
    Pubkey::find_program_address(&[VAULT_SEED], &deal::ID).0
}

fn so_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../target/deploy/deal.so")
}

struct World {
    svm: MagicSVM,
    admin: Keypair,
    usdc: Pubkey,
    prizes: [Pubkey; 8],
}

type Sent = Result<(), TransactionError>;

impl World {
    fn send(&mut self, target: TransactionTarget, signers: &[&Keypair], ixs: &[Instruction]) -> Sent {
        let msg = Message::new(ixs, Some(&signers[0].pubkey()));
        let tx = Transaction::new(signers, msg, self.svm.latest_blockhash_for(target));
        let result = self.svm.send_transaction_to(target, tx).map(|_| ()).map_err(|f| {
            eprintln!("logs: {:#?}", f.meta.logs);
            f.err
        });
        self.svm.expire_blockhash_for(target);
        result
    }

    fn ok(&mut self, target: TransactionTarget, signers: &[&Keypair], ixs: &[Instruction]) {
        self.send(target, signers, ixs).unwrap_or_else(|e| panic!("{target:?} failed: {e:?}"));
    }

    fn token_balance(&self, target: TransactionTarget, account: Pubkey) -> u64 {
        self.svm
            .get_account_for(target, &addr(account))
            .map_or(0, |a| u64::from_le_bytes(a.data[64..72].try_into().unwrap()))
    }

    fn seat(&self, target: TransactionTarget, player: Pubkey) -> Seat {
        let account = self.svm.get_account_for(target, &addr(seat_pda(player))).unwrap();
        Seat::try_deserialize(&mut &account.data[..]).unwrap()
    }

    fn ledger(&self, player: Pubkey) -> Ledger {
        let account = self.svm.get_account_for(Base, &addr(ledger_pda(player))).unwrap();
        Ledger::try_deserialize(&mut &account.data[..]).unwrap()
    }

    fn validator(&self) -> Pubkey {
        Pubkey::new_from_array(self.svm.validator_identity().to_bytes())
    }

    fn lamports(&self, target: TransactionTarget, k: Pubkey) -> u64 {
        self.svm.get_account_for(target, &addr(k)).map_or(0, |a| a.lamports)
    }

    fn create_mint(&mut self) -> Pubkey {
        let mint = Keypair::new();
        let admin = key(&self.admin);
        let rent = self.svm.base().minimum_balance_for_rent_exemption(82);
        let mut init = vec![0u8, 6];
        init.extend_from_slice(admin.as_ref());
        init.push(0);
        let ixs = [
            system_instruction::create_account(
                &self.admin.pubkey(),
                &mint.pubkey(),
                rent,
                82,
                &addr(TOKEN_PROGRAM),
            ),
            Instruction {
                program_id: addr(TOKEN_PROGRAM),
                accounts: vec![
                    AccountMeta::new(mint.pubkey(), false),
                    AccountMeta::new_readonly(solana_sdk_ids::sysvar::rent::id(), false),
                ],
                data: init,
            },
        ];
        let admin_kp = self.admin.insecure_clone();
        self.ok(Base, &[&admin_kp, &mint], &ixs);
        key(&mint)
    }

    /// Creates `owner`'s ATA if needed and mints `amount` into it.
    fn fund(&mut self, owner: Pubkey, mint: Pubkey, amount: u64) -> Pubkey {
        let account = ata(owner, mint);
        let admin = key(&self.admin);
        let mut mint_to = vec![7u8];
        mint_to.extend_from_slice(&amount.to_le_bytes());
        let ixs = [
            Instruction {
                program_id: addr(ATA_PROGRAM),
                accounts: vec![
                    AccountMeta::new(addr(admin), true),
                    AccountMeta::new(addr(account), false),
                    AccountMeta::new_readonly(addr(owner), false),
                    AccountMeta::new_readonly(addr(mint), false),
                    AccountMeta::new_readonly(addr(system_program::ID), false),
                    AccountMeta::new_readonly(addr(TOKEN_PROGRAM), false),
                ],
                data: vec![1], // CreateIdempotent
            },
            Instruction {
                program_id: addr(TOKEN_PROGRAM),
                accounts: vec![
                    AccountMeta::new(addr(mint), false),
                    AccountMeta::new(addr(account), false),
                    AccountMeta::new_readonly(addr(admin), true),
                ],
                data: mint_to,
            },
        ];
        let admin_kp = self.admin.insecure_clone();
        self.ok(Base, &[&admin_kp], &ixs);
        account
    }

    /// Fresh SVM with the program, eight mock mints and a funded vault.
    fn boot() -> Option<World> {
        if !so_path().exists() {
            eprintln!("SKIPPED: {} not found; build it with cargo build-sbf", so_path().display());
            return None;
        }
        let mut svm = MagicSVM::new();
        svm.add_program_from_file(addr(deal::ID), so_path()).unwrap();
        let admin = Keypair::new();
        svm.airdrop(&admin.pubkey(), 100_000_000_000).unwrap();
        let mut w = World { svm, admin, usdc: Pubkey::default(), prizes: [Pubkey::default(); 8] };
        w.usdc = w.create_mint();
        w.prizes = std::array::from_fn(|i| if i == USDC_ASSET { w.usdc } else { w.create_mint() });
        let vault = vault_pda();
        let admin = key(&w.admin);
        let admin_kp = w.admin.insecure_clone();
        let validator = w.validator();
        w.ok(
            Base,
            &[&admin_kp],
            &[ix(
                instruction::InitVault { validator, asset_mints: w.prizes },
                accounts::InitVault {
                    admin,
                    vault,
                    usdc_mint: w.usdc,
                    system_program: system_program::ID,
                },
            )],
        );
        for mint in w.prizes {
            w.fund(vault, mint, 1_000 * USDC);
        }
        Some(w)
    }

    fn new_player(&mut self) -> Keypair {
        let player = Keypair::new();
        self.svm.airdrop(&player.pubkey(), 2_000_000_000).unwrap();
        self.fund(key(&player), self.usdc, 200 * USDC);
        player
    }

    /// The one base transaction that buys a round. Opens and delegates the
    /// seat when needed, and tops the escrow up to one token account's rent.
    fn buy_ixs(&self, player: Pubkey, operator: Pubkey) -> Vec<Instruction> {
        let seat = seat_pda(player);
        let mut ixs = vec![];
        let seat_account = self.svm.get_account_for(Base, &addr(seat)).filter(|a| a.lamports > 0);
        if seat_account.is_none() {
            ixs.push(ix(
                instruction::OpenSeat { operator },
                accounts::OpenSeat { player, seat, system_program: system_program::ID },
            ));
        }
        if seat_account.map_or(true, |a| a.owner == addr(deal::ID)) {
            ixs.push(ix(
                instruction::DelegateSeat {},
                accounts::DelegateSeat {
                    player,
                    vault: vault_pda(),
                    buffer_seat: delegate_buffer_pda_from_delegated_account_and_owner_program(&seat, &deal::ID),
                    delegation_record_seat: delegation_record_pda_from_delegated_account(&seat),
                    delegation_metadata_seat: delegation_metadata_pda_from_delegated_account(&seat),
                    seat,
                    owner_program: deal::ID,
                    delegation_program: DelegationProgram::id(),
                    system_program: system_program::ID,
                },
            ));
        }
        ixs.push(self.buy_ix(player));
        let rent = |n| self.svm.base().minimum_balance_for_rent_exemption(n);
        let shortfall = (rent(0) + rent(165)).saturating_sub(self.lamports(Base, escrow_pda(player)));
        if shortfall > 0 {
            // The escrow is a system account, so a plain transfer funds it. The
            // Delegation Program's top-up would add the escrow's rent again.
            ixs.push(system_instruction::transfer(&addr(player), &addr(escrow_pda(player)), shortfall));
        }
        ixs
    }

    fn buy_ix(&self, player: Pubkey) -> Instruction {
        ix(
            instruction::BuyRound {},
            accounts::BuyRound {
                player,
                ledger: ledger_pda(player),
                vault: vault_pda(),
                player_usdc: ata(player, self.usdc),
                vault_usdc: ata(vault_pda(), self.usdc),
                token_program: TOKEN_PROGRAM,
                system_program: system_program::ID,
            },
        )
    }

    fn start_ix(operator: Pubkey, player: Pubkey, player_box: u8) -> Instruction {
        ix(
            instruction::StartRound { player_box },
            accounts::StartRound {
                operator,
                seat: seat_pda(player),
                ledger: ledger_pda(player),
                oracle_queue: DEFAULT_EPHEMERAL_QUEUE.to_bytes().into(),
                program_identity: Pubkey::find_program_address(&[b"identity"], &deal::ID).0,
                vrf_program: VRF_PROGRAM_ID.to_bytes().into(),
                slot_hashes: SLOT_HASHES,
                system_program: system_program::ID,
            },
        )
    }

    fn open_ix(operator: Pubkey, player: Pubkey, box_idx: u8) -> Instruction {
        ix(
            instruction::OpenBox { box_idx },
            accounts::OpenBox {
                operator,
                seat: seat_pda(player),
                oracle_queue: DEFAULT_EPHEMERAL_QUEUE.to_bytes().into(),
                program_identity: Pubkey::find_program_address(&[b"identity"], &deal::ID).0,
                vrf_program: VRF_PROGRAM_ID.to_bytes().into(),
                slot_hashes: SLOT_HASHES,
                system_program: system_program::ID,
            },
        )
    }

    fn answer_ix(operator: Pubkey, player: Pubkey, deal: bool) -> Instruction {
        ix(instruction::Answer { deal }, accounts::Answer { operator, seat: seat_pda(player) })
    }

    fn settle_ix(&self, operator: Pubkey, player: Pubkey) -> Instruction {
        ix(
            instruction::Settle {},
            accounts::Settle {
                operator,
                seat: seat_pda(player),
                vault: vault_pda(),
                magic_fee_vault: magic_fee_vault_pda_from_validator(&self.validator()),
                deal_program: deal::ID,
                magic_program: MagicProgram::id(),
                magic_context: MAGIC_CONTEXT_ID.to_bytes().into(),
            },
        )
    }

    fn claim_ix(player: Pubkey, mint: Pubkey) -> Instruction {
        ix(
            instruction::Claim {},
            accounts::Claim {
                player,
                seat: seat_pda(player),
                ledger: ledger_pda(player),
                vault: vault_pda(),
                mint,
                vault_token: ata(vault_pda(), mint),
                player_token: ata(player, mint),
                token_program: TOKEN_PROGRAM,
                associated_token_program: ATA_PROGRAM,
                system_program: system_program::ID,
            },
        )
    }

    /// Buys a round on base, starts it on the ER and draws its board.
    fn buy_and_start(&mut self, player: &Keypair, operator: &Keypair, player_box: u8) {
        let ixs = self.buy_ixs(key(player), key(operator));
        self.ok(Base, &[player], &ixs);
        self.ok(Ephemeral, &[operator], &[Self::start_ix(key(operator), key(player), player_box)]);
        assert_eq!(self.fulfill(), vec![None], "board draw");
    }

    /// Opens boxes 1, 2, 3 and takes the first offer.
    fn deal_at_first_offer(&mut self, operator: &Keypair, player: Pubkey) {
        for b in 1..=3 {
            self.open(operator, player, b);
        }
        self.ok(Ephemeral, &[operator], &[Self::answer_ix(key(operator), player, true)]);
    }

    fn settle(&mut self, operator: &Keypair, player: Pubkey) {
        let settle = self.settle_ix(key(operator), player);
        self.ok(Ephemeral, &[operator], &[settle]);
    }

    /// Advances one slot, which runs every pending VRF callback, and returns
    /// each callback's custom error code, or `None` when it succeeded.
    fn fulfill(&mut self) -> Vec<Option<u32>> {
        let slot = self.svm.ephemeral().get_sysvar::<solana_clock::Clock>().slot;
        self.svm
            .warp_to_slot(slot + 1)
            .into_iter()
            .map(|r| match r {
                Ok(_) => None,
                Err(f) => match f.err {
                    TransactionError::InstructionError(_, InstructionError::Custom(c)) => Some(c),
                    other => panic!("callback failed outside the program: {other:?}\n{:#?}", f.meta.logs),
                },
            })
            .collect()
    }

    /// Opens one box on the ER with the operator and runs its callback.
    fn open(&mut self, operator: &Keypair, player: Pubkey, box_idx: u8) {
        self.ok(Ephemeral, &[operator], &[Self::open_ix(key(operator), player, box_idx)]);
        assert_eq!(self.fulfill(), vec![None], "callback for box {box_idx}");
    }
}

fn custom(sent: Sent) -> u32 {
    match sent {
        Err(TransactionError::InstructionError(_, InstructionError::Custom(c))) => c,
        other => panic!("expected a custom error, got {other:?}"),
    }
}

/// One wallet signature buys the round; the deal's USDC arrives without another.
/// Also: player box locked, wrong operator, duplicate and stale callbacks,
/// buying twice, starting twice, settling twice, and paying twice.
#[test]
fn deal_pays_usdc_without_a_player_signature() {
    let Some(mut w) = World::boot() else { return };
    w.svm.set_vrf_randomness(Some([0; 32])); // always remaining[0]
    let player_kp = w.new_player();
    let operator_kp = Keypair::new(); // never funded
    let (player, operator) = (key(&player_kp), key(&operator_kp));
    let player_usdc = ata(player, w.usdc);
    let vault_usdc = ata(vault_pda(), w.usdc);
    let vault_before = w.token_balance(Base, vault_usdc);

    let ixs = w.buy_ixs(player, operator);
    assert_eq!(ixs.len(), 4, "open, delegate, buy, top up in one transaction");
    let message = Message::new(&ixs, Some(&player_kp.pubkey()));
    let size = 1 + 64 + message.serialize().len();
    assert!(size <= 1232, "sign-up transaction is {size} bytes");
    println!("sign-up transaction: {size} bytes");
    w.ok(Base, &[&player_kp], &ixs);
    assert_eq!(w.token_balance(Base, player_usdc), 195 * USDC);
    assert_eq!(w.token_balance(Base, vault_usdc), vault_before + 5 * USDC);
    let on_base = w.svm.get_account_for(Base, &addr(seat_pda(player))).unwrap();
    assert_eq!(on_base.owner, addr(DelegationProgram::id()), "seat is delegated");
    let rent = w.svm.base().minimum_balance_for_rent_exemption(104);
    assert_eq!(on_base.lamports, rent + SEAT_FEE_LAMPORTS);
    let escrow = w.svm.get_account_for(Base, &addr(escrow_pda(player))).unwrap();
    assert_eq!(escrow.owner, addr(system_program::ID));
    let rent = |n| w.svm.base().minimum_balance_for_rent_exemption(n);
    assert_eq!(escrow.lamports, rent(0) + rent(165), "one token account above the escrow's rent");

    let buy = w.buy_ix(player);
    assert_eq!(custom(w.send(Base, &[&player_kp], &[buy])), ROUND_IN_PROGRESS);

    let stranger = Keypair::new();
    let start = World::start_ix(key(&stranger), player, 7);
    assert_eq!(custom(w.send(Ephemeral, &[&stranger], &[start])), ANCHOR_HAS_ONE);
    // No box opens before the board is drawn. Starting again retries the draw:
    // the first answer sets the board and the second is stale.
    w.ok(Ephemeral, &[&operator_kp], &[World::start_ix(operator, player, 6)]);
    let early = w.send(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 0)]);
    assert_eq!(custom(early), WRONG_PHASE);
    w.ok(Ephemeral, &[&operator_kp], &[World::start_ix(operator, player, 7)]);
    assert_eq!(w.fulfill(), vec![None, Some(STALE_CALLBACK)]);
    assert_eq!(w.seat(Ephemeral, player).player_box, 7);
    let again = World::start_ix(operator, player, 7);
    assert_eq!(custom(w.send(Ephemeral, &[&operator_kp], &[again])), ROUND_NOT_BOUGHT);

    // The player's box cannot be opened before six other boxes.
    let locked = w.send(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 7)]);
    assert_eq!(custom(locked), PLAYER_BOX_LOCKED);

    // Duplicate: a retry for the same open queues a second identical request.
    // The first callback wins and the second is rejected.
    w.ok(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 0)]);
    w.ok(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 0)]);
    assert_eq!(w.fulfill(), vec![None, Some(STALE_CALLBACK)]);

    // Once box 2 is requested, another box is refused until its draw lands.
    w.ok(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 2)]);
    let switched = w.send(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 1)]);
    assert_eq!(custom(switched), BOX_CHOSEN);
    assert_eq!(w.fulfill(), vec![None]);
    let s = w.seat(Ephemeral, player);
    assert_eq!(s.boxes[1], deal::HIDDEN);
    assert_eq!((s.opened(), s.phase), (2, Phase::Choose));

    w.open(&operator_kp, player, 3);
    let s = w.seat(Ephemeral, player);
    assert_eq!((s.phase, s.offer_cents()), (Phase::Offer, Some(136)));
    let early = w.settle_ix(operator, player);
    assert_eq!(custom(w.send(Ephemeral, &[&operator_kp], &[early])), WRONG_PHASE);
    w.ok(Ephemeral, &[&operator_kp], &[World::answer_ix(operator, player, true)]);

    w.settle(&operator_kp, player);
    assert_eq!(w.token_balance(Base, player_usdc), 195 * USDC + DEAL_UNITS);
    assert_eq!(w.token_balance(Base, vault_usdc), vault_before + 5 * USDC - DEAL_UNITS);
    assert_eq!(w.seat(Base, player).phase, Phase::Settled(Payout::Usdc(DEAL_UNITS)));
    let l = w.ledger(player);
    assert_eq!((l.rounds_bought, l.rounds_paid, l.won_cents), (1, 1, 136));
    let owner = w.svm.get_account_for(Base, &addr(seat_pda(player))).unwrap().owner;
    assert_eq!(owner, addr(DelegationProgram::id()), "seat stays delegated");

    let twice = w.settle_ix(operator, player);
    assert_eq!(custom(w.send(Ephemeral, &[&operator_kp], &[twice])), WRONG_PHASE);
    let usdc = w.usdc;
    assert_eq!(custom(w.send(Base, &[&player_kp], &[World::claim_ix(player, usdc)])), ALREADY_PAID);
    assert_eq!(w.lamports(Base, operator), 0, "operator never needed lamports");
}

/// No deal to the end pays the prize. The escrow pays for the new token
/// account, and the next buy refills it. A second win of the same asset is free.
/// Round 1 keeps the player's box and round 2 swaps it for the last one. Round 3
/// draws a board with USDC on the winning value, which needs no new account.
#[test]
fn no_deal_pays_the_prize_and_the_escrow_opens_its_token_account() {
    let Some(mut w) = World::boot() else { return };
    let player_kp = w.new_player();
    let operator_kp = Keypair::new();
    let (player, operator) = (key(&player_kp), key(&operator_kp));
    let slot = 6u8; // slots 0..=5 go to boxes 1..=6; the final box draws remaining[0]
    let units = 750_000; // slot 6 is 75 cents
    let account_rent = w.svm.base().minimum_balance_for_rent_exemption(165);

    for (round, board_rnd) in [(1u64, [7; 32]), (2, [7; 32]), (3, [0; 32])] {
        let top_up = w.buy_ixs(player, operator).len();
        assert_eq!(top_up, [4, 2, 1][round as usize - 1], "round 2 only refills the escrow");
        w.svm.set_vrf_randomness(Some(board_rnd));
        w.buy_and_start(&player_kp, &operator_kp, 0);
        w.svm.set_vrf_randomness(Some([0; 32]));
        let asset = w.seat(Ephemeral, player).board[slot as usize] as usize;
        assert_eq!(asset == USDC_ASSET, round == 3);
        let token_account = ata(player, w.prizes[asset]);
        let tokens_before = w.token_balance(Base, token_account);
        let escrow_before = w.lamports(Base, escrow_pda(player));
        let player_before = w.lamports(Base, player);
        for b in 1..=6 {
            w.open(&operator_kp, player, b);
            if w.seat(Ephemeral, player).phase == Phase::Offer {
                w.ok(Ephemeral, &[&operator_kp], &[World::answer_ix(operator, player, false)]);
            }
        }
        // Either of the last two boxes ends the round, but the choice is final.
        let (chosen, other) = if round == 2 { (7, 0) } else { (0, 7) };
        w.ok(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, chosen)]);
        let refused = w.send(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, other)]);
        assert_eq!(custom(refused), BOX_CHOSEN);
        assert_eq!(w.fulfill(), vec![None]);
        assert_eq!(w.seat(Ephemeral, player).player_box, chosen);
        assert_eq!(w.seat(Ephemeral, player).phase, Phase::Won(Payout::Prize(slot)));

        w.settle(&operator_kp, player);
        assert_eq!(w.token_balance(Base, token_account), tokens_before + units);
        let spent = escrow_before - w.lamports(Base, escrow_pda(player));
        assert_eq!(spent, if round == 1 { account_rent } else { 0 });
        assert_eq!(w.lamports(Base, player), player_before, "payout cost the wallet nothing");
        assert_eq!(w.ledger(player).won_cents, 75 * round);
    }
    // Nothing was spent in rounds 2 and 3, so the next buy is a single instruction.
    assert_eq!(w.buy_ixs(player, operator).len(), 1);
}

/// 26 rounds on one seat. Round 25 pays and undelegates in one settle, and the
/// 26th buy delegates the seat again.
#[test]
fn seat_is_delegated_again_after_25_rounds() {
    let Some(mut w) = World::boot() else { return };
    w.svm.set_vrf_randomness(Some([0; 32]));
    let player_kp = w.new_player();
    let operator_kp = Keypair::new();
    let (player, operator) = (key(&player_kp), key(&operator_kp));
    let seat_owner = |w: &World| w.svm.get_account_for(Base, &addr(seat_pda(player))).unwrap().owner;

    for round in 1..=ROUNDS_PER_DELEGATION + 1 {
        let ixs = w.buy_ixs(player, operator).len();
        assert_eq!(ixs, match round { 1 => 4, 26 => 2, _ => 1 }, "round {round}");
        w.buy_and_start(&player_kp, &operator_kp, 0);
        w.deal_at_first_offer(&operator_kp, player);
        if round == ROUNDS_PER_DELEGATION {
            // The Delegation Program closes the delegation record and metadata
            // when it undelegates. MagicSVM 0.3.1 leaves them, and then takes the
            // seat for delegated again when `pay_out` touches it.
            let seat = seat_pda(player);
            for pda in [
                delegation_record_pda_from_delegated_account(&seat),
                delegation_metadata_pda_from_delegated_account(&seat),
            ] {
                w.svm.set_account(addr(pda), Default::default()).unwrap();
            }
        }
        w.settle(&operator_kp, player);

        let l = w.ledger(player);
        assert_eq!((l.rounds_bought, l.rounds_paid), (round, round));
        assert_eq!(
            w.token_balance(Base, ata(player, w.usdc)),
            200 * USDC - round as u64 * (5 * USDC - DEAL_UNITS)
        );
        if round == ROUNDS_PER_DELEGATION {
            assert_eq!(seat_owner(&w), addr(deal::ID), "round 25 undelegates");
        } else {
            assert_eq!(seat_owner(&w), addr(DelegationProgram::id()), "round {round}");
        }
    }
}

/// MagicBlock can drop a failed action and land the commit alone. MagicSVM
/// rolls the commit back instead, so write the committed seat by hand.
#[test]
fn claim_pays_a_commit_whose_action_was_dropped() {
    let Some(mut w) = World::boot() else { return };
    w.svm.set_vrf_randomness(Some([0; 32]));
    let player_kp = w.new_player();
    let operator_kp = Keypair::new();
    let player = key(&player_kp);
    let usdc = w.usdc;
    w.buy_and_start(&player_kp, &operator_kp, 0);
    w.deal_at_first_offer(&operator_kp, player);

    // Nothing is committed yet, so nothing is payable.
    assert_eq!(custom(w.send(Base, &[&player_kp], &[World::claim_ix(player, usdc)])), ERROR_BASE + 6);

    let mut seat = w.seat(Ephemeral, player);
    seat.settle().unwrap();
    let mut data = vec![];
    anchor_lang::AccountSerialize::try_serialize(&seat, &mut data).unwrap();
    let mut on_base = w.svm.get_account_for(Base, &addr(seat_pda(player))).unwrap();
    on_base.data = data;
    w.svm.set_account(addr(seat_pda(player)), on_base).unwrap();

    // Only the Delegation Program can run the action.
    let mut direct = ix(
        instruction::PayOut {},
        accounts::PayOut {
            vault: vault_pda(),
            ledger: ledger_pda(player),
            player,
            mint: usdc,
            vault_token: ata(vault_pda(), usdc),
            player_token: ata(player, usdc),
            token_program: TOKEN_PROGRAM,
            associated_token_program: ATA_PROGRAM,
            system_program: system_program::ID,
            source_program: deal::ID,
            escrow_auth: seat_pda(player),
            escrow: escrow_pda(player),
        },
    );
    direct.accounts.last_mut().unwrap().is_signer = false;
    assert_eq!(custom(w.send(Base, &[&player_kp], &[direct])), UNAUTHORIZED);

    let prize = w.prizes[0];
    let wrong_mint = World::claim_ix(player, prize);
    assert_eq!(custom(w.send(Base, &[&player_kp], &[wrong_mint])), ERROR_BASE + 7);
    w.ok(Base, &[&player_kp], &[World::claim_ix(player, usdc)]);
    assert_eq!(w.token_balance(Base, ata(player, usdc)), 195 * USDC + DEAL_UNITS);
    assert_eq!(custom(w.send(Base, &[&player_kp], &[World::claim_ix(player, usdc)])), ALREADY_PAID);
}

#[test]
fn vault_holds_the_configured_prizes() {
    let Some(w) = World::boot() else { return };
    let account = w.svm.get_account_for(Base, &addr(vault_pda())).unwrap();
    let vault = Vault::try_deserialize(&mut &account.data[..]).unwrap();
    assert_eq!(vault.usdc_mint, w.usdc);
    assert_eq!(vault.asset_mints, w.prizes);
}
