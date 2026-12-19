use hydra_api::instruction::ephemeral as hydra;
use magicsvm::{
    MagicSVM,
    TransactionTarget::{self, Base, Ephemeral as Er},
};
use serde_json::Value;
use solana_account::Account;
use solana_address::Address;
use solana_clock::Clock;
use solana_instruction::{error::InstructionError, AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;
use solana_transaction_error::TransactionError::InstructionError as Failed;

const ID: Address = Address::from_str_const("F5J65tGUThpX7szCtzoMovezq3rewatkMQmZy3pBDRxa");
const FEED: Address = Address::from_str_const("Cy6KSY9DCcJ5HiKL3H4ir6XiSC1PczCCJj7LEe9Y8A7x");
const ORACLE: Address = Address::from_str_const("PriCems5tHihc6UDXDjzjeawomAwBduWMGAi8ZUjppd");
const DLP: Address = Address::from_str_const("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
const QUEUE: Address = Address::from_str_const("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");

fn boot() -> (MagicSVM, Keypair) {
    let payer = Keypair::new();
    let mut vm = MagicSVM::new();
    vm.add_program_from_file(ID, "../target/deploy/volgarden.so")
        .unwrap();
    let fixture =
        std::env::var_os("HYDRA_SO").unwrap_or_else(|| "fixtures/hydra_ephemeral.so".into());
    vm.add_program_from_file(hydra::PROGRAM_ID, fixture)
        .unwrap();
    vm.airdrop(&payer.pubkey(), 1_000_000_000).unwrap();
    (vm, payer)
}

fn pda(program: Address, tag: &[u8], key: Address) -> Address {
    Address::find_program_address(&[tag, key.as_ref()], &program).0
}

// Use the built IDL for order, privileges and discriminators. MagicSVM has its own SDK graph.
fn ix(name: &str, keys: &[(&str, Address)], args: &[u8]) -> Instruction {
    let idl: Value =
        serde_json::from_slice(&std::fs::read("../target/idl/volgarden.json").unwrap()).unwrap();
    let def = idl["instructions"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["name"] == name)
        .unwrap();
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

fn send(
    vm: &mut MagicSVM,
    target: TransactionTarget,
    payer: &Keypair,
    instructions: &[Instruction],
) -> Result<(), solana_transaction_error::TransactionError> {
    vm.expire_blockhash_for(target);
    let message = Message::new(instructions, Some(&payer.pubkey()));
    let tx = Transaction::new(&[payer], message, vm.latest_blockhash_for(target));
    vm.send_transaction_to(target, tx).map(|_| ()).map_err(|e| {
        eprintln!("{:?}", e.meta.logs);
        e.err
    })
}

fn delegate(
    name: &str,
    payer: Address,
    account: Address,
    key: Address,
    validator: Address,
) -> Instruction {
    ix(
        name,
        &[
            ("admin", payer),
            ("payer", payer),
            ("probe", account),
            ("guest", account),
            ("owner_program", ID),
            ("delegation_program", DLP),
            ("buffer_probe", pda(ID, b"buffer", account)),
            ("buffer_guest", pda(ID, b"buffer", account)),
            ("delegation_record_probe", pda(DLP, b"delegation", account)),
            ("delegation_record_guest", pda(DLP, b"delegation", account)),
            (
                "delegation_metadata_probe",
                pda(DLP, b"delegation-metadata", account),
            ),
            (
                "delegation_metadata_guest",
                pda(DLP, b"delegation-metadata", account),
            ),
        ],
        &[key.as_ref(), validator.as_ref()].concat(),
    )
}

fn setup_probe() -> (MagicSVM, Keypair, Address) {
    let (mut vm, admin) = boot();
    let probe = pda(ID, b"probe", FEED);
    let init = ix(
        "initialize_probe",
        &[("admin", admin.pubkey()), ("probe", probe)],
        FEED.as_ref(),
    );
    let del = delegate(
        "delegate_probe",
        admin.pubkey(),
        probe,
        FEED,
        vm.validator_identity(),
    );
    send(&mut vm, Base, &admin, &[init]).unwrap();
    send(&mut vm, Base, &admin, &[del]).unwrap();
    assert_eq!(vm.get_account_for(Base, &probe).unwrap().owner, DLP);
    assert_eq!(vm.get_account_for(Er, &probe).unwrap().owner, ID);
    (vm, admin, probe)
}

fn u64_at(data: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(data[offset..offset + 8].try_into().unwrap())
}

#[test]
fn crank_only_ticks_the_bound_feed_and_survives_staleness() {
    let (mut vm, admin, probe) = setup_probe();
    let mut clock = vm.ephemeral().get_sysvar::<Clock>();
    let mut data = vec![0; 144];
    data[73..81].copy_from_slice(&4500i64.to_le_bytes());
    data[93..101].copy_from_slice(&clock.unix_timestamp.to_le_bytes());
    let feed = Account {
        lamports: 2_000_000,
        data,
        owner: ORACLE,
        ..Default::default()
    };
    vm.set_account(FEED, feed.clone()).unwrap();
    let wrong = Address::new_unique();
    vm.set_account(wrong, feed.clone()).unwrap();
    let crank = Address::find_program_address(
        &[b"crank", probe.as_ref(), FEED.as_ref()],
        &hydra::PROGRAM_ID,
    )
    .0;
    let keys = [
        ("admin", admin.pubkey()),
        ("probe", probe),
        ("crank", crank),
        ("vault", hydra::EPHEMERAL_VAULT_ID),
        ("magic_program", hydra::MAGIC_PROGRAM_ID),
        ("hydra_program", hydra::PROGRAM_ID),
    ];
    let schedule = ix("schedule_tick", &keys, &10u64.to_le_bytes());
    send(&mut vm, Er, &admin, &[schedule]).unwrap();
    assert_eq!(
        vm.get_account_for(Er, &crank).unwrap().owner,
        hydra::PROGRAM_ID
    );
    let tick = |feed| ix("tick", &[("probe", probe), ("feed", feed)], &[]);
    assert_eq!(
        send(&mut vm, Er, &admin, &[tick(FEED)]),
        Err(Failed(0, InstructionError::IncorrectAuthority))
    );
    assert_eq!(
        send(&mut vm, Er, &admin, &[tick(wrong)]),
        Err(Failed(0, InstructionError::Custom(2001)))
    );
    let mut invalid_owner = feed.clone();
    invalid_owner.owner = ID;
    vm.set_account(FEED, invalid_owner).unwrap();
    assert_eq!(
        send(&mut vm, Er, &admin, &[tick(FEED)]),
        Err(Failed(0, InstructionError::Custom(2004)))
    );
    vm.set_account(FEED, feed.clone()).unwrap();
    let run = [hydra::trigger(crank, admin.pubkey()), tick(FEED)];
    vm.warp_to_slot(clock.slot + 10);
    send(&mut vm, Er, &admin, &run).unwrap();
    clock.slot += 20;
    clock.unix_timestamp += 6;
    vm.set_sysvar(&clock);
    send(&mut vm, Er, &admin, &run).unwrap();
    let state = vm.get_account_for(Er, &probe).unwrap();
    assert_eq!(u64_at(&state.data, 104), 2);
    assert_eq!(u64_at(&state.data, 112), 1);
    assert_eq!(u64_at(&state.data, 120), 4500);
    // Recover from the stale tick and complete a full measurement window.
    let mut fresh = feed;
    fresh.data[93..101].copy_from_slice(&clock.unix_timestamp.to_le_bytes());
    for price in 4501i64..=5500 {
        clock.slot += 10;
        vm.set_sysvar(&clock);
        fresh.data[73..81].copy_from_slice(&price.to_le_bytes());
        vm.set_account(FEED, fresh.clone()).unwrap();
        send(&mut vm, Er, &admin, &run).unwrap();
    }
    let final_state = vm.get_account_for(Er, &probe).unwrap();
    assert_eq!(u64_at(&final_state.data, 104), 1002);
    assert_eq!(u64_at(&final_state.data, 112), 1);
    assert_eq!(u64_at(&final_state.data, 168), 10);
    assert_eq!(u64_at(&final_state.data, 176), 1000);
    send(&mut vm, Er, &admin, &[ix("cancel_tick", &keys, &[])]).unwrap();
    assert_eq!(
        &vm.get_account_for(Er, &probe).unwrap().data[72..104],
        &[0; 32]
    );
}

#[test]
fn scoped_callback_only() {
    let (mut vm, admin, probe) = setup_probe();
    vm.set_vrf_randomness(Some([37; 32]));
    let slot = vm.ephemeral().get_sysvar::<Clock>().slot;
    let user = Keypair::new();
    let request = ix(
        "request_random",
        &[
            ("payer", user.pubkey()),
            ("probe", probe),
            ("oracle_queue", QUEUE),
            (
                "program_identity",
                Address::find_program_address(&[b"identity"], &ID).0,
            ),
        ],
        &[],
    );
    send(&mut vm, Er, &user, &[request]).unwrap();
    let forged = ix(
        "on_random",
        &[("probe", probe), ("vrf_program_identity", admin.pubkey())],
        &[&[8; 32][..], &slot.to_le_bytes()].concat(),
    );
    assert_eq!(
        send(&mut vm, Er, &admin, &[forged]),
        Err(Failed(0, InstructionError::Custom(2012)))
    );
    let mut results = vm.warp_to_slot(slot + 1);
    assert_eq!(results.len(), 1);
    results.pop().unwrap().unwrap();
    let state = vm.get_account_for(Er, &probe).unwrap();
    assert_eq!(state.data[184], 2);
    assert_eq!(u64_at(&state.data, 185), slot);
    assert_eq!(u64_at(&state.data, 193), slot + 1);
    assert_eq!(&state.data[201..233], &[37; 32]);
}

#[test]
fn sponsored_guest_returns_with_ten_owner_writes() {
    let (mut vm, payer) = boot();
    let owner = Keypair::new();
    let guest = pda(ID, b"guest", owner.pubkey());
    let open = delegate(
        "open_guest",
        payer.pubkey(),
        guest,
        owner.pubkey(),
        vm.validator_identity(),
    );
    send(&mut vm, Base, &payer, &[open]).unwrap();
    assert_eq!(vm.get_account_for(Base, &guest).unwrap().owner, DLP);
    let owner_ix = |name, signer| ix(name, &[("owner", signer), ("guest", guest)], &[]);
    for name in ["poke", "close_guest"] {
        assert!(send(&mut vm, Er, &payer, &[owner_ix(name, payer.pubkey())]).is_err());
    }
    assert_eq!(vm.get_balance(&owner.pubkey()).unwrap_or_default(), 0);
    for _ in 0..10 {
        send(&mut vm, Er, &owner, &[owner_ix("poke", owner.pubkey())]).unwrap();
    }
    send(
        &mut vm,
        Er,
        &owner,
        &[owner_ix("close_guest", owner.pubkey())],
    )
    .unwrap();
    let settled = vm.get_account_for(Base, &guest).unwrap();
    assert_eq!(settled.owner, ID);
    assert_eq!(&settled.data[8..40], owner.pubkey().as_ref());
    assert_eq!(u64_at(&settled.data, 40), 10);
}
