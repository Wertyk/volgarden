use serde_json::Value;
use std::sync::LazyLock;

pub static IDL: LazyLock<Value> = LazyLock::new(|| {
    serde_json::from_slice(&std::fs::read("../target/idl/volgarden.json").unwrap()).unwrap()
});

pub fn definition(group: &str, name: &str) -> &'static Value {
    IDL[group]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["name"] == name)
        .unwrap_or_else(|| panic!("missing {group}.{name}"))
}

// Follow the public IDL, including nested zero-copy structs and fixed arrays.
// No dependency on the program or its domain types.
fn size(ty: &Value) -> usize {
    if let Some(name) = ty["defined"]["name"].as_str() {
        fields(name).iter().map(|f| size(&f["type"])).sum()
    } else if let Some(array) = ty["array"].as_array() {
        size(&array[0]) * array[1].as_u64().unwrap() as usize
    } else {
        match ty.as_str().unwrap() {
            "pubkey" => 32,
            "u64" | "i64" => 8,
            "u32" => 4,
            "u16" => 2,
            "bool" | "u8" => 1,
            other => panic!("unknown type {other}"),
        }
    }
}

fn fields(name: &str) -> &'static [Value] {
    definition("types", name)["type"]["fields"]
        .as_array()
        .unwrap()
}

#[derive(Clone, Copy)]
pub struct View<'a>(pub &'static str, pub &'a [u8]);

impl<'a> View<'a> {
    pub fn bytes(self, path: &str) -> &'a [u8] {
        &self.1[self.range(path)]
    }

    pub fn range(self, path: &str) -> std::ops::Range<usize> {
        let mut range = 0..self.1.len();
        let mut name = self.0;
        for part in path.split('.') {
            let mut offset = 0;
            let field = fields(name)
                .iter()
                .find(|f| {
                    if f["name"] == part {
                        true
                    } else {
                        offset += size(&f["type"]);
                        false
                    }
                })
                .unwrap_or_else(|| panic!("{name}.{part}"));
            let ty = &field["type"];
            let start = range.start + offset;
            range = start..start + size(ty);
            name = ty["defined"]["name"].as_str().unwrap_or("");
        }
        range
    }

    pub fn n(self, path: &str) -> u64 {
        let mut b = [0; 8];
        let value = self.bytes(path);
        b[..value.len()].copy_from_slice(value);
        u64::from_le_bytes(b)
    }
}
