use crate::support::{layout::IDL, *};
use magicsvm::TransactionTarget::{self, Base, Ephemeral as Er};
use solana_address::Address;
use solana_instruction::{error::InstructionError, AccountMeta, Instruction};
use solana_transaction_error::TransactionError::{
    InstructionError as Failed, InvalidWritableAccount,
};

fn meta<'a>(ix: &'a mut Instruction, field: &str) -> &'a mut AccountMeta {
    let instructions = IDL["instructions"].as_array().unwrap();
    let def = instructions
        .iter()
        .find(|def| {
            let disc: Vec<u8> = serde_json::from_value(def["discriminator"].clone()).unwrap();
            ix.data.starts_with(&disc)
        })
        .unwrap();
    let index = def["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .position(|a| a["name"] == field)
        .unwrap_or_else(|| panic!("missing {}.{field}", def["name"]));
    &mut ix.accounts[index]
}

fn with_key(ix: &Instruction, field: &str, key: Address) -> Instruction {
    let mut changed = ix.clone();
    meta(&mut changed, field).pubkey = key;
    changed
}

impl Run {
    // A wallet marked writable on the ER must pay the fee. Otherwise
    // use Bob so the fee payer cannot restore a privilege under test.
    fn test_payer(&self, target: TransactionTarget, ix: &Instruction) -> usize {
        if target == Er {
            for who in [ADMIN, ALICE, KEEPER] {
                if ix
                    .accounts
                    .iter()
                    .any(|a| a.pubkey == self.key(who) && a.is_writable && a.is_signer)
                {
                    return who;
                }
            }
        }
        BOB
    }

    #[track_caller]
    fn init_writes(&mut self, ix: &Instruction, fields: &[&str]) {
        for field in fields {
            let mut readonly = ix.clone();
            let account = meta(&mut readonly, field);
            assert!(account.is_writable);
            account.is_writable = false;
            assert_eq!(
                self.transact(Base, BOB, &[readonly]),
                Err(Failed(0, InstructionError::PrivilegeEscalation)),
                "{field}"
            );
        }
    }

    #[track_caller]
    fn delegation_accounts(&mut self, ix: &Instruction, field: &str) {
        let buffer = format!("buffer_{field}");
        let record = format!("delegation_record_{field}");
        let metadata = format!("delegation_metadata_{field}");
        let pdas = [buffer.as_str(), record.as_str(), metadata.as_str()];
        self.privileges(Base, ix, &[], &pdas);
        self.wrong_keys(Base, ix, &pdas, 2006);
        self.wrong_keys(Base, ix, &["owner_program"], 2012);
        self.wrong_keys(Base, ix, &["system_program"], 3008);
        // Keep the PDA checks valid to isolate the delegation program address.
        let other = Address::new_unique();
        let mut changed = with_key(ix, "delegation_program", other);
        let account = meta(&mut changed, field).pubkey;
        meta(&mut changed, &record).pubkey = pda(other, b"delegation", account);
        meta(&mut changed, &metadata).pubkey = pda(other, b"delegation-metadata", account);
        self.refuses(Base, ADMIN, changed, 2012);
    }

    #[track_caller]
    fn privileges(
        &mut self,
        target: TransactionTarget,
        ix: &Instruction,
        signers: &[&str],
        writable: &[&str],
    ) {
        for field in signers {
            let mut unsigned = ix.clone();
            let account = meta(&mut unsigned, field);
            assert!(account.is_signer, "{field}");
            account.is_signer = false;
            if target == Er {
                account.is_writable = false;
            }
            self.refuses(target, BOB, unsigned, 3010);
        }
        for field in writable {
            let mut readonly = ix.clone();
            let account = meta(&mut readonly, field);
            assert!(account.is_writable, "{field}");
            account.is_writable = false;
            let payer = self.test_payer(target, &readonly);
            self.refuses(target, payer, readonly, 2000);
        }
    }

    #[track_caller]
    fn wrong_keys(
        &mut self,
        target: TransactionTarget,
        ix: &Instruction,
        fields: &[&str],
        code: u32,
    ) {
        for field in fields {
            // Substitute an ER-writable account for writable system accounts.
            let replacement = match *field {
                "magic_context" | "oracle_queue" => {
                    hydra_api::instruction::ephemeral::EPHEMERAL_VAULT_ID
                }
                "vault" => {
                    meta(&mut self.call("commit_market", ADMIN, &[]), "magic_context").pubkey
                }
                _ => Address::new_unique(),
            };
            let payer = self.test_payer(target, ix);
            self.refuses(target, payer, with_key(ix, field, replacement), code);
        }
    }

    #[track_caller]
    fn player_accounts(&mut self, target: TransactionTarget, ix: &Instruction, writable: &[&str]) {
        self.privileges(target, ix, &["owner"], writable);
        // A different signer fails the address check before has_one runs.
        let other = with_key(ix, "owner", self.key(KEEPER));
        self.refuses(target, self.test_payer(target, &other), other, 2006);
        let player = self.g.players[ALICE];
        let payer = self.test_payer(target, ix);
        for (field, original) in [("owner", self.key(ALICE)), ("market", self.g.market)] {
            self.set_field(player, field, self.key(KEEPER).as_ref());
            self.refuses(target, payer, ix.clone(), 2001);
            self.set_field(player, field, original.as_ref());
        }
        if target == Er {
            let account = self.vm.get_account_for(Er, &player).unwrap();
            let bump = layout::View("Player", &account.data[8..]).n("bump") as u8;
            self.set_field(player, "bump", &[bump ^ 1]);
            self.refuses(target, payer, ix.clone(), 2006);
            self.set_field(player, "bump", &[bump]);
        }
    }
}

#[test]
fn player_owner_and_market() {
    let mut r = Run::new();
    r.warm();
    r.join(ALICE);
    r.buy(ALICE, 0);
    for name in ["buy", "sell"] {
        let trade = r.call(name, ALICE, &order(0, DEW, 0));
        r.player_accounts(Er, &trade, &["market", "player"]);
    }

    r.advance(0, 120);
    r.bell();
    let exit = r.call("exit", ALICE, &[]);
    r.player_accounts(Er, &exit, &["owner", "market", "player", "magic_context"]);
    r.wrong_keys(Er, &exit, &["magic_context"], 2012);
    r.wrong_keys(Er, &exit, &["magic_program"], 3008);
    r.send(Er, ALICE, exit);
    r.finish_dlp_cleanup(ALICE);

    r.vm.airdrop(&r.key(BOB), 1_000_000_000).unwrap();
    r.destination();
    let withdraw = r.call("withdraw", ALICE, &DEW.to_le_bytes());
    r.player_accounts(Base, &withdraw, &["player", "vault", "destination"]);
}

#[test]
fn scheduled_feed_address_and_owner() {
    let mut r = Run::new();
    // The trigger must still supply the original Oracle account to satisfy Hydra.
    r.set_field(r.g.market, "feed", Address::new_unique().as_ref());
    r.tick(1, 50_000);
    assert_eq!(r.field("last_tick_slot"), r.clock.slot);
    assert_eq!(r.field("state.meter.stale_ticks"), 1);
    assert_eq!(r.field("state.meter.samples"), 0);
    r.set_field(r.g.market, "feed", FEED.as_ref());
    r.advance(10, 1);
    r.publish(50_000, 0, ID);
    r.trigger(0);
    assert_eq!(r.field("state.meter.stale_ticks"), 2);
    assert_eq!(r.field("state.meter.samples"), 0);
    r.tick(1, 50_000);
    assert_eq!(r.field("state.meter.samples"), 1);
    assert_eq!(r.field("state.meter.stale_ticks"), 2);
}

#[test]
fn crank_management() {
    let mut r = Run::new();
    let cancel = r.manage("cancel_tick", 0);
    r.refuses(Er, ADMIN, r.manage("schedule_tick", 1), 6101);
    r.refuses(Er, ADMIN, r.manage("cancel_tick", 1), 6101);
    r.refuses(Er, ADMIN, with_key(&cancel, "admin", r.key(BOB)), 2001);
    r.privileges(Er, &cancel, &["admin"], &["market", "crank", "vault"]);
    r.wrong_keys(
        Er,
        &cancel,
        &["vault", "magic_program", "hydra_program"],
        2012,
    );
    // Keep an existing writable crank when replacing Hydra's vault or Magic program.
    r.wrong_keys(
        Er,
        &r.manage("schedule_tick", 0),
        &["vault", "magic_program", "hydra_program"],
        2012,
    );
    r.send(Er, ADMIN, cancel);
    r.refuses(Er, ADMIN, r.manage("cancel_tick", 0), 6101);
    let empty = with_key(&r.manage("cancel_tick", 0), "crank", Address::default());
    // The empty crank equals the system program, which the ER refuses as writable.
    assert_eq!(r.transact(Er, ADMIN, &[empty]), Err(InvalidWritableAccount));
    r.refuses(Er, ADMIN, r.manage("schedule_tick", 0), 2502);
    let schedule = r.manage("schedule_tick", 1);
    r.refuses(Er, ADMIN, with_key(&schedule, "admin", r.key(BOB)), 2001);
    r.privileges(Er, &schedule, &["admin"], &["market", "crank", "vault"]);
    r.send(Er, ADMIN, schedule);
    let tick = r.call("tick", ADMIN, &[]);
    r.privileges(Er, &tick, &[], &["market"]);
    r.wrong_keys(Er, &tick, &["instructions_sysvar"], 2012);
    r.privileges(
        Er,
        &r.call("tick_fallback", ADMIN, &[]),
        &["admin"],
        &["market"],
    );
}

#[test]
fn rollup_admin_and_bell() {
    let mut r = Run::new();
    let config = r.call("set_config", ADMIN, &config(600));
    r.privileges(Er, &config, &["admin"], &["market"]);
    let commit = r.call("commit_market", ADMIN, &[]);
    r.refuses(Er, BOB, with_key(&commit, "admin", r.key(BOB)), 2001);
    r.privileges(
        Er,
        &commit,
        &["admin"],
        &["admin", "market", "magic_context"],
    );
    r.wrong_keys(Er, &commit, &["magic_context"], 2012);
    r.wrong_keys(Er, &commit, &["magic_program"], 3008);
    let ring = r.call("ring_bell", KEEPER, &[]);
    r.privileges(Er, &ring, &["payer"], &["payer", "market", "oracle_queue"]);
    r.wrong_keys(Er, &ring, &["oracle_queue", "slot_hashes"], 2012);
    r.wrong_keys(Er, &ring, &["program_identity"], 2006);
    r.wrong_keys(Er, &ring, &["vrf_program", "system_program"], 3008);
    r.refuses(Er, KEEPER, ring, 6024);
    let mut callback = r.call("on_bell", KEEPER, &[0; 40]);
    r.privileges(Er, &callback, &["vrf_program_identity"], &[]);
    // The authenticated callback is constructed by the VRF program.
    assert!(meta(&mut callback, "market").is_writable);
    r.privileges(Er, &r.call("void_season", KEEPER, &[]), &[], &["market"]);
    r.join(ALICE);
    r.privileges(
        Er,
        &r.call("harvest", ALICE, &[]),
        &[],
        &["market", "player"],
    );
}

#[test]
fn initialization_and_market_delegation() {
    let mut r = Run::empty();
    r.vm.airdrop(&r.key(BOB), 1_000_000_000).unwrap();
    let init = r.init();
    r.wrong_keys(Base, &init, &["market", "mint"], 2006);
    r.wrong_keys(
        Base,
        &init,
        &[
            "token_program",
            "associated_token_program",
            "system_program",
        ],
        3008,
    );
    r.privileges(Base, &init, &["admin"], &[]);
    let wrong = r.key(BOB);
    let mut authority = with_key(&init, "authority", wrong);
    meta(&mut authority, "vault").pubkey = ata(wrong, r.g.mint);
    r.refuses(Base, ADMIN, authority, 2006);
    let bad_vault = with_key(&init, "vault", Address::new_unique());
    assert_eq!(
        r.transact(Base, ADMIN, &[bad_vault]),
        Err(Failed(0, InstructionError::MissingAccount))
    );
    r.init_writes(&init, &["admin", "market", "mint", "vault"]);
    r.initialize(ADMIN);
    r.refuses(Base, ADMIN, r.call("set_config", ADMIN, &config(600)), 6105);
    r.advance(101, 0);
    r.refuses(Base, ADMIN, r.call("tick_fallback", ADMIN, &[]), 6105);
    let delegate = r.call("delegate_market", ADMIN, &[]);
    r.privileges(Base, &delegate, &["admin"], &["admin", "market"]);
    r.refuses(Base, ADMIN, with_key(&delegate, "admin", r.key(BOB)), 2006);
    r.wrong_keys(Base, &delegate, &["feed"], 2006);
    for (field, original) in [("admin", r.key(ADMIN)), ("feed", FEED)] {
        r.set_field(r.g.market, field, r.key(BOB).as_ref());
        r.refuses(Base, ADMIN, delegate.clone(), 2001);
        r.set_field(r.g.market, field, original.as_ref());
    }
    r.delegation_accounts(&delegate, "market");
    r.send(Base, ADMIN, delegate);
    r.assert_delegated(r.g.market);
}

#[test]
fn join_rejoin_and_withdraw_accounts() {
    let mut r = Run::new();
    r.vm.airdrop(&r.key(BOB), 1_000_000_000).unwrap();
    r.destination();
    let join = r.join_ix(ALICE);
    r.wrong_keys(Base, &join, &["player"], 2006);
    r.privileges(Base, &join, &["payer"], &["mint", "vault"]);
    r.wrong_keys(Base, &join, &["token_program"], 3008);
    r.init_writes(&join, &["payer", "player"]);
    r.delegation_accounts(&join, "player");

    // Duplicates retain valid SPL data, isolating the PDA and ATA checks.
    let mint = Address::new_unique();
    let vault = Address::new_unique();
    r.vm.set_account(mint, r.vm.get_account(&r.g.mint).unwrap())
        .unwrap();
    r.vm.set_account(vault, r.vm.get_account(&r.g.vault).unwrap())
        .unwrap();
    let withdraw = r.call("withdraw", ALICE, &DEW.to_le_bytes());
    let check_vault = |r: &mut Run, ix: &Instruction| {
        r.wrong_keys(Base, ix, &["authority"], 2006);
        r.refuses(Base, ADMIN, with_key(ix, "mint", mint), 2006);
        r.refuses(Base, ADMIN, with_key(ix, "vault", vault), 2009);
        let original = r.vm.get_account(&r.g.vault).unwrap();
        let mut wrong_owner = original.clone();
        wrong_owner.data[32..64].copy_from_slice(r.key(KEEPER).as_ref());
        r.vm.set_account(r.g.vault, wrong_owner).unwrap();
        r.refuses(Base, ADMIN, ix.clone(), 2015);
        r.vm.set_account(r.g.vault, original).unwrap();
    };
    check_vault(&mut r, &join);
    r.join(ALICE);
    let rejoin = r.call("rejoin", ALICE, &[]);
    r.refuses(Base, ADMIN, rejoin.clone(), 2004);
    r.send(Er, ALICE, r.call("exit", ALICE, &[]));
    r.finish_dlp_cleanup(ALICE);

    check_vault(&mut r, &withdraw);
    r.refuses(
        Base,
        ADMIN,
        r.call("withdraw", ALICE, &0u64.to_le_bytes()),
        6015,
    );
    r.wrong_keys(Base, &withdraw, &["token_program"], 3008);
    r.privileges(Base, &rejoin, &["payer", "owner"], &["payer", "player"]);
    r.wrong_keys(Base, &rejoin, &["market"], 2006);
    r.delegation_accounts(&rejoin, "player");
    r.send(Base, ADMIN, rejoin);
    r.assert_delegated(r.g.players[ALICE]);
}

#[test]
fn typed_accounts_require_the_expected_program_and_data() {
    let mut r = Run::new();
    r.join(ALICE);
    let harvest = r.call("harvest", ALICE, &[]);
    let config = r.call("set_config", ADMIN, &config(600));
    r.refuses(Er, KEEPER, with_key(&harvest, "player", r.g.market), 3002);
    r.refuses(
        Er,
        ADMIN,
        with_key(&config, "market", r.g.players[ALICE]),
        3002,
    );
    r.refuses(Base, ADMIN, config, 3007);
    r.send(Er, ALICE, r.call("exit", ALICE, &[]));
    r.finish_dlp_cleanup(ALICE);
    r.destination();
    let withdraw = r.call("withdraw", ALICE, &DEW.to_le_bytes());
    for field in ["mint", "vault", "destination"] {
        r.refuses(Base, ADMIN, with_key(&withdraw, field, FEED), 3007);
        r.refuses(
            Base,
            ADMIN,
            with_key(&withdraw, field, Address::new_unique()),
            3012,
        );
    }
}
