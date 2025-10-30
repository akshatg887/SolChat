use anchor_lang::prelude::*;
use anchor_spl::token::{self, Token, TokenAccount, Transfer};

declare_id!("BZ5Z67xFRgyCaobqDnRw2p2NDPu8EoqMFwV55rENVsBR");

#[program]
pub mod solchat_solana {
    use super::*;

    /// Initialize the phone registry
    pub fn initialize(ctx: Context<Initialize>) -> Result<()> {
        let registry = &mut ctx.accounts.registry;
        registry.authority = ctx.accounts.authority.key();
        registry.entry_count = 0;
        registry.bump = ctx.bumps.registry;
        Ok(())
    }

    /// Register a user's phone hash to their wallet address
    pub fn register_user(
        ctx: Context<RegisterUser>,
        phone_hash: [u8; 32],
    ) -> Result<()> {
        let registry = &mut ctx.accounts.registry;
        let phone_entry = &mut ctx.accounts.phone_entry;

        // Check if phone is already registered
        require!(
            phone_entry.owner == Pubkey::default(),
            ErrorCode::PhoneAlreadyRegistered
        );

        // Register the phone hash to the user
        phone_entry.phone_hash = phone_hash;
        phone_entry.owner = ctx.accounts.user.key();
        phone_entry.bump = ctx.bumps.phone_entry;

        registry.entry_count = registry.entry_count.checked_add(1).unwrap();

        emit!(UserRegisteredEvent {
            phone_hash,
            owner: ctx.accounts.user.key(),
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Update a user's phone hash
    pub fn update_user(
        ctx: Context<UpdateUser>,
        old_phone_hash: [u8; 32],
        new_phone_hash: [u8; 32],
    ) -> Result<()> {
        let old_entry = &mut ctx.accounts.old_phone_entry;
        let new_entry = &mut ctx.accounts.new_phone_entry;

        // Verify the caller owns the old phone hash
        require!(
            old_entry.owner == ctx.accounts.user.key(),
            ErrorCode::Unauthorized
        );

        // Clear old entry
        old_entry.owner = Pubkey::default();
        old_entry.phone_hash = [0u8; 32];

        // Set new entry
        new_entry.phone_hash = new_phone_hash;
        new_entry.owner = ctx.accounts.user.key();
        new_entry.bump = ctx.bumps.new_phone_entry;

        emit!(UserRegisteredEvent {
            phone_hash: new_phone_hash,
            owner: ctx.accounts.user.key(),
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Send SOL payment to a user identified by their phone hash
    pub fn send_payment(
        ctx: Context<SendPayment>,
        _phone_hash: [u8; 32],
        amount: u64,
    ) -> Result<()> {
        let phone_entry = &ctx.accounts.phone_entry;

        // Verify phone is registered
        require!(
            phone_entry.owner != Pubkey::default(),
            ErrorCode::PhoneNotFound
        );

        // Transfer SOL from sender to recipient
        let transfer_instruction = anchor_lang::solana_program::system_instruction::transfer(
            &ctx.accounts.sender.key(),
            &phone_entry.owner,
            amount,
        );

        anchor_lang::solana_program::program::invoke(
            &transfer_instruction,
            &[
                ctx.accounts.sender.to_account_info(),
                ctx.accounts.recipient.to_account_info(),
                ctx.accounts.system_program.to_account_info(),
            ],
        )?;

        emit!(PaymentSentEvent {
            from: ctx.accounts.sender.key(),
            to: phone_entry.owner,
            amount,
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }

    /// Send SPL token payment to a user identified by their phone hash
    pub fn send_token_payment(
        ctx: Context<SendTokenPayment>,
        _phone_hash: [u8; 32],
        amount: u64,
    ) -> Result<()> {
        let phone_entry = &ctx.accounts.phone_entry;

        // Verify phone is registered
        require!(
            phone_entry.owner != Pubkey::default(),
            ErrorCode::PhoneNotFound
        );

        // Transfer tokens from sender to recipient
        let cpi_accounts = Transfer {
            from: ctx.accounts.sender_token_account.to_account_info(),
            to: ctx.accounts.recipient_token_account.to_account_info(),
            authority: ctx.accounts.sender.to_account_info(),
        };

        let cpi_program = ctx.accounts.token_program.to_account_info();
        let cpi_ctx = CpiContext::new(cpi_program, cpi_accounts);

        token::transfer(cpi_ctx, amount)?;

        emit!(PaymentSentEvent {
            from: ctx.accounts.sender.key(),
            to: phone_entry.owner,
            amount,
            timestamp: Clock::get()?.unix_timestamp,
        });

        Ok(())
    }
}

#[derive(Accounts)]
pub struct Initialize<'info> {
    #[account(
        init,
        payer = authority,
        space = 8 + Registry::INIT_SPACE,
        seeds = [b"registry"],
        bump
    )]
    pub registry: Account<'info, Registry>,
    
    #[account(mut)]
    pub authority: Signer<'info>,
    
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(phone_hash: [u8; 32])]
pub struct RegisterUser<'info> {
    #[account(mut, seeds = [b"registry"], bump = registry.bump)]
    pub registry: Account<'info, Registry>,
    
    #[account(
        init,
        payer = user,
        space = 8 + PhoneEntry::INIT_SPACE,
        seeds = [b"phone_entry", phone_hash.as_ref()],
        bump
    )]
    pub phone_entry: Account<'info, PhoneEntry>,
    
    #[account(mut)]
    pub user: Signer<'info>,
    
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(old_phone_hash: [u8; 32], new_phone_hash: [u8; 32])]
pub struct UpdateUser<'info> {
    #[account(mut, seeds = [b"registry"], bump = registry.bump)]
    pub registry: Account<'info, Registry>,
    
    #[account(
        mut,
        seeds = [b"phone_entry", old_phone_hash.as_ref()],
        bump = old_phone_entry.bump,
        constraint = old_phone_entry.owner == user.key() @ ErrorCode::Unauthorized
    )]
    pub old_phone_entry: Account<'info, PhoneEntry>,
    
    #[account(
        init,
        payer = user,
        space = 8 + PhoneEntry::INIT_SPACE,
        seeds = [b"phone_entry", new_phone_hash.as_ref()],
        bump
    )]
    pub new_phone_entry: Account<'info, PhoneEntry>,
    
    #[account(mut)]
    pub user: Signer<'info>,
    
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(phone_hash: [u8; 32])]
pub struct SendPayment<'info> {
    #[account(
        seeds = [b"phone_entry", phone_hash.as_ref()],
        bump = phone_entry.bump
    )]
    pub phone_entry: Account<'info, PhoneEntry>,
    
    #[account(mut)]
    pub sender: Signer<'info>,
    
    /// CHECK: This account is validated through the phone_entry
    #[account(mut)]
    pub recipient: AccountInfo<'info>,
    
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(phone_hash: [u8; 32])]
pub struct SendTokenPayment<'info> {
    #[account(
        seeds = [b"phone_entry", phone_hash.as_ref()],
        bump = phone_entry.bump
    )]
    pub phone_entry: Account<'info, PhoneEntry>,
    
    #[account(mut)]
    pub sender: Signer<'info>,
    
    #[account(mut)]
    pub sender_token_account: Account<'info, TokenAccount>,
    
    #[account(mut)]
    pub recipient_token_account: Account<'info, TokenAccount>,
    
    pub token_program: Program<'info, Token>,
}

#[account]
#[derive(InitSpace)]
pub struct Registry {
    pub authority: Pubkey,
    pub entry_count: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct PhoneEntry {
    pub phone_hash: [u8; 32],
    pub owner: Pubkey,
    pub bump: u8,
}

#[event]
pub struct UserRegisteredEvent {
    pub phone_hash: [u8; 32],
    pub owner: Pubkey,
    pub timestamp: i64,
}

#[event]
pub struct PaymentSentEvent {
    pub from: Pubkey,
    pub to: Pubkey,
    pub amount: u64,
    pub timestamp: i64,
}

#[error_code]
pub enum ErrorCode {
    #[msg("Phone number already registered")]
    PhoneAlreadyRegistered,
    #[msg("Phone number not found")]
    PhoneNotFound,
    #[msg("Unauthorized access")]
    Unauthorized,
}
