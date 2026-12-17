//! Spec verification step 2: a full game in both modes on MagicSVM.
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
    deal::{accounts, instruction, Game, Payout, Phase, Vault, GAME_SEED, PRIZE_CENTS, VAULT_SEED},
    ephemeral_rollups_sdk::{
        anchor::{DelegationProgram, MagicProgram},
        consts::MAGIC_CONTEXT_ID,
        pda::{
            delegate_buffer_pda_from_delegated_account_and_owner_program,
            delegation_metadata_pda_from_delegated_account,
            delegation_record_pda_from_delegated_account,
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
const PRIZE_AMOUNTS: [u64; 8] = [15, 9, 55, 4, 25, 10, 75, 25];
const ERROR_BASE: u32 = 6000;
const PLAYER_BOX_LOCKED: u32 = ERROR_BASE + 2;
const STALE_CALLBACK: u32 = ERROR_BASE + 5;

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

fn game_pda(player: Pubkey) -> Pubkey {
    Pubkey::find_program_address(&[GAME_SEED, player.as_ref()], &deal::ID).0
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

    fn game(&self, target: TransactionTarget, player: Pubkey) -> Option<Game> {
        let account = self.svm.get_account_for(target, &addr(game_pda(player)))?;
        Game::try_deserialize(&mut &account.data[..]).ok()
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

    /// Fresh SVM with the program, nine mock mints and a funded vault.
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
        for i in 0..8 {
            w.prizes[i] = w.create_mint();
        }
        let vault = vault_pda();
        let admin = key(&w.admin);
        let admin_kp = w.admin.insecure_clone();
        w.ok(
            Base,
            &[&admin_kp],
            &[ix(
                instruction::InitVault { prize_mints: w.prizes, prize_amounts: PRIZE_AMOUNTS },
                accounts::InitVault {
                    admin,
                    vault,
                    usdc_mint: w.usdc,
                    system_program: system_program::ID,
                },
            )],
        );
        w.fund(vault, w.usdc, 1_000 * USDC);
        for i in 0..8 {
            w.fund(vault, w.prizes[i], 10 * PRIZE_AMOUNTS[i]);
        }
        Some(w)
    }

    fn new_player(&mut self) -> Keypair {
        let player = Keypair::new();
        self.svm.airdrop(&player.pubkey(), 2_000_000_000).unwrap();
        self.fund(key(&player), self.usdc, 20 * USDC);
        player
    }

    fn start_and_delegate_ixs(&self, player: Pubkey, operator: Pubkey, player_box: u8) -> Vec<Instruction> {
        let game = game_pda(player);
        let mut delegate = ix(
            instruction::DelegateGame {},
            accounts::DelegateGame {
                player,
                buffer_game: delegate_buffer_pda_from_delegated_account_and_owner_program(&game, &deal::ID),
                delegation_record_game: delegation_record_pda_from_delegated_account(&game),
                delegation_metadata_game: delegation_metadata_pda_from_delegated_account(&game),
                game,
                owner_program: deal::ID,
                delegation_program: DelegationProgram::id(),
                system_program: system_program::ID,
            },
        );
        delegate.accounts.push(AccountMeta::new_readonly(self.svm.validator_identity(), false));
        vec![
            ix(
                instruction::StartGame { operator, player_box },
                accounts::StartGame {
                    player,
                    game,
                    vault: vault_pda(),
                    player_usdc: ata(player, self.usdc),
                    vault_usdc: ata(vault_pda(), self.usdc),
                    token_program: TOKEN_PROGRAM,
                    system_program: system_program::ID,
                },
            ),
            delegate,
        ]
    }

    fn open_ix(operator: Pubkey, player: Pubkey, box_idx: u8) -> Instruction {
        ix(
            instruction::OpenBox { box_idx },
            accounts::OpenBox {
                operator,
                game: game_pda(player),
                oracle_queue: DEFAULT_EPHEMERAL_QUEUE.to_bytes().into(),
                program_identity: Pubkey::find_program_address(&[b"identity"], &deal::ID).0,
                vrf_program: VRF_PROGRAM_ID.to_bytes().into(),
                slot_hashes: SLOT_HASHES,
                system_program: system_program::ID,
            },
        )
    }

    fn answer_ix(operator: Pubkey, player: Pubkey, deal: bool) -> Instruction {
        ix(instruction::Answer { deal }, accounts::Answer { operator, game: game_pda(player) })
    }

    fn finish_ix(operator: Pubkey, player: Pubkey) -> Instruction {
        ix(
            instruction::Finish {},
            accounts::Finish {
                operator,
                game: game_pda(player),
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
                game: game_pda(player),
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

/// Start + delegate in one base transaction, three opens, take the 80% offer,
/// finish, claim USDC. Also: player box locked, duplicate and stale callbacks.
#[test]
fn deal_at_first_offer_pays_usdc() {
    let Some(mut w) = World::boot() else { return };
    w.svm.set_vrf_randomness(Some([0; 32])); // always remaining[0]
    let player_kp = w.new_player();
    let operator_kp = Keypair::new(); // never funded
    let (player, operator) = (key(&player_kp), key(&operator_kp));
    let player_usdc = ata(player, w.usdc);
    let vault_usdc = ata(vault_pda(), w.usdc);
    let vault_before = w.token_balance(Base, vault_usdc);

    let ixs = w.start_and_delegate_ixs(player, operator, 7);
    w.ok(Base, &[&player_kp], &ixs);
    assert_eq!(w.token_balance(Base, player_usdc), 15 * USDC);
    assert_eq!(w.token_balance(Base, vault_usdc), vault_before + 5 * USDC);
    let base_owner = w.svm.get_account_for(Base, &addr(game_pda(player))).unwrap().owner;
    assert_eq!(base_owner, addr(DelegationProgram::id()), "game is delegated");

    // The player's box cannot be opened before six other boxes.
    let locked = w.send(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 7)]);
    assert_eq!(custom(locked), PLAYER_BOX_LOCKED);

    // Duplicate: a retry for the same open queues a second identical request.
    // The first callback wins and the second is rejected.
    w.ok(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 0)]);
    w.ok(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 0)]);
    assert_eq!(w.fulfill(), vec![None, Some(STALE_CALLBACK)]);

    // Stale: a request for box 1 is superseded by a retry on box 2 before
    // its callback lands; the box 1 callback must not apply to box 2.
    w.ok(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 1)]);
    w.ok(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 2)]);
    assert_eq!(w.fulfill(), vec![Some(STALE_CALLBACK), None]);
    let g = w.game(Ephemeral, player).unwrap();
    assert_eq!(g.boxes[1], deal::HIDDEN);
    assert_eq!((g.opened(), g.phase), (2, Phase::Choose));

    w.open(&operator_kp, player, 3);
    let g = w.game(Ephemeral, player).unwrap();
    assert_eq!(g.phase, Phase::Offer);
    assert_eq!(g.remaining(), vec![3, 4, 5, 6, 7]);
    // 80% of (400 + 250 + 100 + 75 + 25) / 5 = 136 cents.
    assert_eq!(g.offer_cents(), Some(136));

    w.ok(Ephemeral, &[&operator_kp], &[World::answer_ix(operator, player, true)]);
    w.ok(Ephemeral, &[&operator_kp], &[World::finish_ix(operator, player)]);
    let g = w.game(Base, player).expect("game is back on base");
    assert_eq!(g.phase, Phase::Settled(Payout::Usdc(1_360_000)));

    w.ok(Base, &[&player_kp], &[World::claim_ix(player, w.usdc)]);
    assert_eq!(w.token_balance(Base, player_usdc), 15 * USDC + 1_360_000);
    assert_eq!(w.token_balance(Base, vault_usdc), vault_before + 5 * USDC - 1_360_000);
    assert!(w.game(Base, player).is_none(), "claim closes the game");
    assert_eq!(w.lamports(Base, operator), 0, "operator never needed lamports");

    // A second claim has nothing to claim.
    assert!(w.send(Base, &[&player_kp], &[World::claim_ix(player, w.usdc)]).is_err());
}

/// No deal at any offer, then the player's own box; claim pays its prize asset.
/// The same player starts a second game, so a closed game can be restarted.
#[test]
fn no_deal_to_the_end_pays_the_prize() {
    let Some(mut w) = World::boot() else { return };
    w.svm.set_vrf_randomness(Some([0; 32]));
    let player_kp = w.new_player();
    let operator_kp = Keypair::new();
    let (player, operator) = (key(&player_kp), key(&operator_kp));

    for round in 0..2 {
        let ixs = w.start_and_delegate_ixs(player, operator, 0);
        w.ok(Base, &[&player_kp], &ixs);
        for b in 1..=6 {
            w.open(&operator_kp, player, b);
            if w.game(Ephemeral, player).unwrap().phase == Phase::Offer {
                w.ok(Ephemeral, &[&operator_kp], &[World::answer_ix(operator, player, false)]);
            }
        }
        // After six opens a non-player box is refused; the player's box settles.
        let refused = w.send(Ephemeral, &[&operator_kp], &[World::open_ix(operator, player, 7)]);
        assert_eq!(custom(refused), ERROR_BASE + 3);
        w.open(&operator_kp, player, 0);
        // Slots 0..=5 went to boxes 1..=6; the player's box draws remaining[0] = 6.
        let slot = 6u8;
        assert_eq!(w.game(Ephemeral, player).unwrap().phase, Phase::Settled(Payout::Prize(slot)));

        w.ok(Ephemeral, &[&operator_kp], &[World::finish_ix(operator, player)]);
        let mint = w.prizes[slot as usize];
        let vault_before = w.token_balance(Base, ata(vault_pda(), mint));
        // Claiming with the wrong mint fails.
        assert_eq!(custom(w.send(Base, &[&player_kp], &[World::claim_ix(player, w.usdc)])), ERROR_BASE + 7);
        w.ok(Base, &[&player_kp], &[World::claim_ix(player, mint)]);
        let paid = PRIZE_AMOUNTS[slot as usize];
        assert_eq!(w.token_balance(Base, ata(player, mint)), (round + 1) * paid);
        assert_eq!(w.token_balance(Base, ata(vault_pda(), mint)), vault_before - paid);
        assert!(w.game(Base, player).is_none());
        assert_eq!(PRIZE_CENTS[slot as usize], 75);

        // MagicSVM 0.3.1 undelegates by restoring the account and leaves the
        // delegation record and metadata behind; the Delegation Program closes
        // both on a real undelegation. Close them so the next game can delegate.
        let game = game_pda(player);
        for pda in [
            delegation_record_pda_from_delegated_account(&game),
            delegation_metadata_pda_from_delegated_account(&game),
        ] {
            w.svm.set_account(addr(pda), Default::default()).unwrap();
        }
    }
    assert_eq!(w.token_balance(Base, ata(player, w.usdc)), 10 * USDC, "two entries paid");
    assert_eq!(w.lamports(Base, operator), 0);
}

#[test]
fn vault_holds_the_configured_prizes() {
    let Some(w) = World::boot() else { return };
    let account = w.svm.get_account_for(Base, &addr(vault_pda())).unwrap();
    let vault = Vault::try_deserialize(&mut &account.data[..]).unwrap();
    assert_eq!(vault.usdc_mint, w.usdc);
    assert_eq!(vault.prize_mints, w.prizes);
    assert_eq!(vault.prize_amounts, PRIZE_AMOUNTS);
}
