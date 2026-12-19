pub mod layout;
pub mod replay;

use hydra_api::instruction::ephemeral as hydra;
use layout::{definition, View};
use magicsvm::{
    MagicSVM,
    TransactionTarget::{self, Base, Ephemeral as Er},
};
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{error::InstructionError, AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError;
use solana_transaction_error::TransactionError::InstructionError as Failed;

pub const ID: Address = Address::from_str_const("F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa");
pub const FEED: Address = Address::from_str_const("Cy6KSY9DCcJ5HiKL3H4ir6XiSC1PczCCJj7LEe9Y8A7x");
pub const ORACLE: Address = Address::from_str_const("PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd");
const DLP: Address = Address::from_str_const("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
const EU: Address = Address::from_str_const("MEUGGrYPxKk17hCr7wpT6s8dtNokZj5U2L57vjYMS8e");
const QUEUE: Address = Address::from_str_const("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");

pub fn pda(program: Address, tag: &[u8], key: Address) -> Address {
    Address::find_program_address(&[tag, key.as_ref()], &program).0
}

// Use the built IDL for order, privileges and discriminators. MagicSVM has its own SDK graph.
fn ix(name: &str, keys: &[(&str, Address)], args: &[u8]) -> Instruction {
    let def = definition("instructions", name);
    let accounts = def["accounts"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| {
            let field = a["name"].as_str().unwrap();
            let pubkey = keys
                .iter()
                .find(|(k, _)| *k == field)
                .map(|(_, key)| *key)
                .or_else(|| a["address"].as_str().map(|s| s.parse().unwrap()))
                .unwrap_or_else(|| panic!("missing {name}.{field}"));
            AccountMeta {
                pubkey,
                is_signer: a["signer"] == true,
                is_writable: a["writable"] == true,
            }
        })
        .collect();
    let mut data: Vec<u8> = serde_json::from_value(def["discriminator"].clone()).unwrap();
    data.extend_from_slice(args);
    Instruction {
        program_id: ID,
        accounts,
        data,
    }
}

const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA: Address = Address::from_str_const("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
pub const ADMIN: usize = 0;
pub const ALICE: usize = 1;
pub const BOB: usize = 2;
pub const KEEPER: usize = 3;
pub const DEW: u64 = 1_000_000;
pub const GRANT: u64 = 1000 * DEW;
const TREASURY: u64 = 1_000_000 * DEW;

pub fn config(window: u32) -> Vec<u8> {
    [
        &window.to_le_bytes()[..],
        &1_000_000u64.to_le_bytes(),
        &10000u32.to_le_bytes(),
        &(5000 * DEW).to_le_bytes(),
    ]
    .concat()
}
pub fn order(side: u8, input: u64, minimum: u64) -> Vec<u8> {
    [&[side][..], &input.to_le_bytes(), &minimum.to_le_bytes()].concat()
}

pub fn budget(name: &str, units: u64) {
    println!("{name}: {units} CU");
    assert!((1..150_000).contains(&units), "{name}: {units}");
}

#[derive(Clone, Copy)]
pub struct Garden {
    pub admin: usize,
    pub market: Address,
    pub mint: Address,
    pub authority: Address,
    pub vault: Address,
    pub players: [Address; 4],
}

impl Garden {
    fn new(keys: &[Keypair; 4], admin: usize) -> Self {
        let market = Address::find_program_address(
            &[b"market", keys[admin].pubkey().as_ref(), FEED.as_ref()],
            &ID,
        )
        .0;
        let mint = pda(ID, b"mint", market);
        let authority = pda(ID, b"authority", market);
        let vault = ata(authority, mint);
        let players = std::array::from_fn(|i| {
            Address::find_program_address(
                &[b"player", market.as_ref(), keys[i].pubkey().as_ref()],
                &ID,
            )
            .0
        });
        Self {
            admin,
            market,
            mint,
            authority,
            vault,
            players,
        }
    }

    pub fn crank(self, sequence: u64) -> Address {
        let mut seed = [0; 32];
        seed[..8].copy_from_slice(&sequence.to_le_bytes());
        Address::find_program_address(&[b"crank", self.market.as_ref(), &seed], &hydra::PROGRAM_ID)
            .0
    }
}

pub fn ata(owner: Address, mint: Address) -> Address {
    Address::find_program_address(&[owner.as_ref(), TOKEN.as_ref(), mint.as_ref()], &ATA).0
}

pub struct Run {
    pub vm: MagicSVM,
    keys: [Keypair; 4],
    pub g: Garden,
    markets: Vec<Garden>,
    pub logs: Vec<String>,
    pub clock: Clock,
}

impl Run {
    pub fn new() -> Self {
        let mut run = Self::empty();
        run.start(ADMIN);
        run
    }

    pub fn empty() -> Self {
        let mut vm = MagicSVM::new();
        vm.add_program_from_file(ID, "../target/deploy/volgarden.so")
            .unwrap();
        let fixture =
            std::env::var_os("HYDRA_SO").unwrap_or_else(|| "fixtures/hydra_ephemeral.so".into());
        vm.add_program_from_file(hydra::PROGRAM_ID, fixture)
            .unwrap();
        let keys = std::array::from_fn(|_| Keypair::new());
        vm.airdrop(&keys[ADMIN].pubkey(), 2_000_000_000).unwrap();
        let mut clock = vm.ephemeral().get_sysvar::<Clock>();
        clock.unix_timestamp = 1_800_000_000;
        vm.set_sysvar(&clock);
        let mut run = Self {
            vm,
            g: Garden::new(&keys, ADMIN),
            keys,
            markets: vec![],
            logs: vec![],
            clock,
        };
        run.publish(50_000, 0, ORACLE);
        run
    }

    pub fn initialize(&mut self, admin: usize) {
        self.g = Garden::new(&self.keys, admin);
        self.markets.push(self.g);
        let init = self.init();
        self.send(Base, admin, init);
        assert_eq!(
            self.vm.get_account(&self.g.market).unwrap().data.len(),
            3816
        );
        assert_eq!(self.tokens(self.g.vault), TREASURY);
        let mint = self.vm.get_account(&self.g.mint).unwrap();
        assert_eq!(mint.data.len(), 82);
        assert_eq!(mint.data[44], 6);
        let vault = self.vm.get_account(&self.g.vault).unwrap();
        assert_eq!(vault.data.len(), 165);
        assert_eq!(
            View("Market", &self.market()[8..]).bytes("mint"),
            self.g.mint.as_ref()
        );
        assert_eq!(&mint.data[4..36], self.g.authority.as_ref());
        assert_eq!(&vault.data[..32], self.g.mint.as_ref());
        assert_eq!(&vault.data[32..64], self.g.authority.as_ref());
    }

    pub fn start(&mut self, admin: usize) {
        self.initialize(admin);
        self.send(Base, admin, self.call("delegate_market", admin, &[]));
        self.assert_delegated(self.g.market);
        self.send(Er, admin, self.manage("schedule_tick", 0));
        let crank = self.vm.get_account_for(Er, &self.g.crank(0)).unwrap();
        assert_eq!(crank.owner, hydra::PROGRAM_ID);
        assert_eq!(crank.data.len(), 263);
    }

    pub fn init(&self) -> Instruction {
        self.call(
            "initialize",
            self.g.admin,
            &[&TREASURY.to_le_bytes()[..], &config(600)].concat(),
        )
    }

    pub fn key(&self, who: usize) -> Address {
        self.keys[who].pubkey()
    }

    pub fn custom(
        &self,
        name: &str,
        who: usize,
        args: &[u8],
        extra: &[(&str, Address)],
    ) -> Instruction {
        let g = self.g;
        let player = g.players[who];
        let mut keys = extra.to_vec();
        keys.extend([
            ("market", g.market),
            ("admin", self.key(g.admin)),
            ("mint", g.mint),
            ("authority", g.authority),
            ("vault", g.vault),
            ("feed", FEED),
            ("player", player),
            ("owner", self.key(who)),
            (
                "payer",
                self.key(if name == "ring_bell" { who } else { g.admin }),
            ),
            ("owner_program", ID),
            ("delegation_program", DLP),
            (
                "program_identity",
                Address::find_program_address(&[b"identity"], &ID).0,
            ),
            ("oracle_queue", QUEUE),
            ("token_program", TOKEN),
            ("associated_token_program", ATA),
            ("destination", ata(self.key(KEEPER), g.mint)),
            ("buffer_market", pda(ID, b"buffer", g.market)),
            (
                "delegation_record_market",
                pda(DLP, b"delegation", g.market),
            ),
            (
                "delegation_metadata_market",
                pda(DLP, b"delegation-metadata", g.market),
            ),
            ("buffer_player", pda(ID, b"buffer", player)),
            ("delegation_record_player", pda(DLP, b"delegation", player)),
            (
                "delegation_metadata_player",
                pda(DLP, b"delegation-metadata", player),
            ),
        ]);
        ix(name, &keys, args)
    }

    pub fn call(&self, name: &str, who: usize, args: &[u8]) -> Instruction {
        self.custom(name, who, args, &[])
    }

    pub fn manage(&self, name: &str, sequence: u64) -> Instruction {
        self.custom(
            name,
            self.g.admin,
            &[],
            &[
                ("crank", self.g.crank(sequence)),
                ("vault", hydra::EPHEMERAL_VAULT_ID),
            ],
        )
    }

    pub fn join_ix(&self, who: usize) -> Instruction {
        self.call("join", who, self.key(who).as_ref())
    }

    pub fn join(&mut self, who: usize) {
        self.send(Base, self.g.admin, self.join_ix(who));
        assert_eq!(self.balance(who), GRANT);
        self.assert_delegated(self.g.players[who]);
    }

    pub fn assert_delegated(&self, address: Address) {
        assert_eq!(self.vm.get_account(&address).unwrap().owner, DLP);
        assert_eq!(self.vm.get_account_for(Er, &address).unwrap().owner, ID);
        let record = self
            .vm
            .get_account(&pda(DLP, b"delegation", address))
            .unwrap();
        assert_eq!(&record.data[8..40], EU.as_ref());
        assert_eq!(&record.data[40..72], ID.as_ref());
    }
    // MagicSVM 0.3.1 returns the actual committed data and owner but its
    // undelegate_account leaves both DLP PDAs behind. apply_base_account_state
    // would otherwise delegate the player again on the next L1 write.
    pub fn finish_dlp_cleanup(&mut self, who: usize) {
        let player = self.g.players[who];
        assert_eq!(self.vm.get_account(&player).unwrap().owner, ID);
        for tag in [b"delegation".as_slice(), b"delegation-metadata"] {
            let key = pda(DLP, tag, player);
            assert_eq!(self.vm.get_account(&key).unwrap().owner, DLP);
            self.vm.set_account(key, Account::default()).unwrap();
        }
        self.check();
    }

    pub fn destination(&mut self) -> Address {
        let owner = self.key(KEEPER);
        let address = ata(owner, self.g.mint);
        self.send(
            Base,
            ADMIN,
            Instruction {
                program_id: ATA,
                accounts: vec![
                    AccountMeta::new(self.key(ADMIN), true),
                    AccountMeta::new(address, false),
                    AccountMeta::new_readonly(owner, false),
                    AccountMeta::new_readonly(self.g.mint, false),
                    AccountMeta::new_readonly(Address::default(), false),
                    AccountMeta::new_readonly(TOKEN, false),
                ],
                data: vec![1],
            },
        );
        address
    }

    pub fn transact(
        &mut self,
        target: TransactionTarget,
        payer: usize,
        ixs: &[Instruction],
    ) -> Result<u64, TransactionError> {
        self.vm.expire_blockhash_for(target);
        let message = Message::new(ixs, Some(&self.key(payer)));
        let mut signers = vec![&self.keys[payer]];
        for key in &self.keys {
            if key.pubkey() != self.key(payer)
                && message.account_keys[..message.header.num_required_signatures as usize]
                    .contains(&key.pubkey())
            {
                signers.push(key);
            }
        }
        let tx = Transaction::new(&signers, message, self.vm.latest_blockhash_for(target));
        if payer == self.g.admin
            && ixs[0].data.starts_with(
                &serde_json::from_value::<Vec<u8>>(
                    definition("instructions", "join")["discriminator"].clone(),
                )
                .unwrap(),
            )
        {
            // One-byte compact signature count for this single-signer transaction.
            let bytes = 1 + 64 * tx.signatures.len() + tx.message_data().len();
            println!("join: {bytes} bytes");
            assert_eq!(tx.signatures.len(), 1);
            assert!(bytes <= 1232);
        }
        let result = self
            .vm
            .send_transaction_to(target, tx)
            .map(|meta| {
                self.logs.extend(meta.logs);
                meta.compute_units_consumed
            })
            .map_err(|e| {
                eprintln!("{:?}", e.meta.logs);
                e.err
            });
        self.check();
        result
    }

    pub fn send(&mut self, target: TransactionTarget, payer: usize, ix: Instruction) -> u64 {
        self.transact(target, payer, &[ix]).unwrap()
    }

    #[track_caller]
    pub fn refuses(&mut self, target: TransactionTarget, payer: usize, ix: Instruction, code: u32) {
        assert_eq!(
            self.transact(target, payer, &[ix]),
            Err(Failed(0, InstructionError::Custom(code)))
        );
    }

    fn current(&self, address: Address) -> Option<Account> {
        let base = self.vm.get_account(&address)?;
        if base.owner == DLP {
            self.vm.get_account_for(Er, &address)
        } else {
            Some(base)
        }
    }

    pub fn market(&self) -> Vec<u8> {
        self.current(self.g.market).unwrap().data
    }

    pub fn field(&self, name: &str) -> u64 {
        View("Market", &self.market()[8..]).n(name)
    }

    // Keep the PDA and every other field intact to test checks on stored data
    // separately from the account address. Write to the currently active copy.
    pub fn set_field(&mut self, address: Address, path: &str, value: &[u8]) {
        let kind = if address == self.g.market {
            "Market"
        } else {
            "Player"
        };
        let mut base = self.vm.get_account(&address).unwrap();
        let change = |data: &mut [u8]| {
            let range = View(kind, &data[8..]).range(path);
            data[8..][range].copy_from_slice(value);
        };
        if base.owner == DLP {
            let er = self.vm.ephemeral_mut();
            let mut account = er.get_account(&address).unwrap();
            change(&mut account.data);
            er.set_account(address, account).unwrap();
        } else {
            change(&mut base.data);
            self.vm.set_account(address, base).unwrap();
        }
    }

    pub fn tokens(&self, address: Address) -> u64 {
        u64::from_le_bytes(
            self.vm.get_account(&address).unwrap().data[64..72]
                .try_into()
                .unwrap(),
        )
    }

    pub fn balance(&self, who: usize) -> u64 {
        View(
            "Player",
            &self.current(self.g.players[who]).unwrap().data[8..],
        )
        .n("state.balance")
    }

    pub fn check(&self) {
        for g in &self.markets {
            let Some(market) = self.current(g.market) else {
                continue;
            };
            let m = View("Market", &market.data[8..]);
            let players = g
                .players
                .iter()
                .filter_map(|&p| self.current(p))
                .map(|p| {
                    assert_eq!(p.data.len(), 168);
                    View("Player", &p.data[8..]).n("state.balance")
                })
                .sum::<u64>();
            let escrow = m
                .bytes("state.results")
                .chunks_exact(48)
                .map(|r| View("SeasonResult", r).n("escrow"))
                .sum::<u64>();
            assert_eq!(
                self.tokens(g.vault),
                players + m.n("state.treasury") + m.n("state.collateral") + escrow
            );
        }
    }

    pub fn advance(&mut self, slots: u64, seconds: i64) {
        self.clock.slot += slots;
        self.clock.unix_timestamp += seconds;
        self.vm.set_sysvar(&self.clock);
    }

    pub fn publish(&mut self, price: i64, age: i64, owner: Address) {
        let mut data = vec![0; 144];
        data[73..81].copy_from_slice(&price.to_le_bytes());
        data[93..101].copy_from_slice(&(self.clock.unix_timestamp - age).to_le_bytes());
        self.vm
            .set_account(
                FEED,
                Account {
                    lamports: 2_000_000,
                    data,
                    owner,
                    ..Default::default()
                },
            )
            .unwrap();
    }

    pub fn trigger(&mut self, sequence: u64) -> u64 {
        self.transact(
            Er,
            self.g.admin,
            &[
                hydra::trigger(self.g.crank(sequence), self.key(self.g.admin)),
                self.call("tick", ADMIN, &[]),
            ],
        )
        .unwrap()
    }

    pub fn tick(&mut self, seconds: i64, price: i64) -> u64 {
        self.advance(10, seconds);
        self.publish(price, 0, ORACLE);
        self.trigger(0)
    }

    pub fn warm(&mut self) {
        for i in 0..=300 {
            self.tick(1, 50_000 + i % 7);
        }
        assert_eq!(self.field("state.meter.measured_seconds"), 300);
    }

    pub fn buy(&mut self, who: usize, side: u8) -> u64 {
        self.send(
            Er,
            who,
            self.call("buy", who, &order(side, 100 * DEW + 13, 1)),
        )
    }

    pub fn cover(&mut self) {
        for second in 0..120 {
            let units = self.tick(i64::from(second != 0), 50_000 + second * 2 + second % 5);
            if second == 1 {
                budget("tick live", units);
            }
            if second == 90 {
                for name in ["buy", "sell"] {
                    self.refuses(Er, ALICE, self.call(name, ALICE, &order(0, DEW, 0)), 6014);
                }
            }
        }
        self.advance(0, 1);
    }

    pub fn bell(&mut self) {
        self.send(Er, KEEPER, self.call("ring_bell", KEEPER, &[]));
    }

    pub fn callbacks(&mut self, count: usize) {
        self.clock.slot += 1;
        let results = self.vm.warp_to_slot(self.clock.slot);
        assert_eq!(results.len(), count);
        for result in results {
            let meta = result.unwrap();
            budget("on_bell", meta.compute_units_consumed);
            self.logs.extend(meta.logs);
        }
        self.check();
    }
}
