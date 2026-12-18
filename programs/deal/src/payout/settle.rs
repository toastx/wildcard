use anchor_lang::prelude::*;
use anchor_lang::system_program;
use anchor_spl::associated_token::get_associated_token_address;
use anchor_spl::token;
use ephemeral_rollups_sdk::anchor::commit;
use ephemeral_rollups_sdk::ephem::{CallHandler, FoldableIntentBuilder, MagicIntentBundleBuilder};
use ephemeral_rollups_sdk::pda::magic_fee_vault_pda_from_validator;
use ephemeral_rollups_sdk::{ActionArgs, ShortAccountMeta};

use crate::constants::*;
use crate::seat::Seat;
use crate::vault::Vault;

#[commit]
#[derive(Accounts)]
pub struct Settle<'info> {
    pub operator: Signer<'info>,
    #[account(mut, has_one = operator)]
    pub seat: Account<'info, Seat>,
    #[account(seeds = [VAULT_SEED], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: the validator's commit fee vault, checked by address.
    #[account(mut, address = magic_fee_vault_pda_from_validator(&vault.validator))]
    pub magic_fee_vault: UncheckedAccount<'info>,
    /// CHECK: destination program of the scheduled action.
    #[account(address = crate::ID)]
    pub deal_program: UncheckedAccount<'info>,
}

impl<'info> Settle<'info> {
    pub fn handler(&mut self) -> Result<()> {
        let payout = self.seat.settle()?;
        // The commit reads the account's bytes, so write the new phase first.
        self.seat.exit(&crate::ID)?;

        let seat = &self.seat;
        let vault = &self.vault;
        let (player, round, bump) = (seat.player, seat.round, seat.bump);
        let mint = vault.payout_asset(payout, &seat.board).0;

        let meta = |pubkey: Pubkey, is_writable: bool| ShortAccountMeta {
            pubkey: pubkey.to_bytes().into(),
            is_writable,
        };
        let pay_out = CallHandler {
            destination_program: crate::ID,
            // The account order of `PayOut`, up to `source_program`.
            accounts: vec![
                meta(vault.key(), false),
                meta(
                    Pubkey::find_program_address(&[LEDGER_SEED, player.as_ref()], &crate::ID).0,
                    true,
                ),
                meta(player, false),
                meta(mint, false),
                meta(get_associated_token_address(&vault.key(), &mint), true),
                meta(get_associated_token_address(&player, &mint), true),
                meta(token::ID, false),
                meta(anchor_spl::associated_token::ID, false),
                meta(system_program::ID, false),
            ],
            args: ActionArgs::new(anchor_lang::InstructionData::data(
                &crate::instruction::PayOut {},
            )),
            escrow_authority: seat.to_account_info(),
            compute_units: PAY_OUT_COMPUTE_UNITS,
        };

        let builder = MagicIntentBundleBuilder::new(
            seat.to_account_info(),
            self.magic_context.to_account_info(),
            self.magic_program.to_account_info(),
        )
        .magic_fee_vault(self.magic_fee_vault.to_account_info());
        let signer: &[&[u8]] = &[SEAT_SEED, player.as_ref(), &[bump]];
        if round % ROUNDS_PER_DELEGATION == 0 {
            builder
                .commit_and_undelegate(&[seat.to_account_info()])
                .add_post_commit_actions([pay_out])
                .build_and_invoke_signed(&[signer])?;
        } else {
            builder
                .commit(&[seat.to_account_info()])
                .add_post_commit_actions([pay_out])
                .build_and_invoke_signed(&[signer])?;
        }
        Ok(())
    }
}
