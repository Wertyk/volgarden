import { readFile } from "node:fs/promises";
import { rootNodeFromAnchor } from "@codama/nodes-from-anchor";
import { renderVisitor } from "@codama/renderers-js";
import { createFromRoot } from "codama";

const idl = JSON.parse(await readFile("target/idl/volgarden.json", "utf8"));
const codama = createFromRoot(rootNodeFromAnchor(idl));
await codama.accept(
  // Keep Codama from parsing pnpm catalog references as semver ranges.
  renderVisitor("packages/solana/src", {
    generatedFolder: "generated",
    kitImportStrategy: "rootOnly",
    syncPackageJson: false,
    erasableSyntax: true,
  }),
);
