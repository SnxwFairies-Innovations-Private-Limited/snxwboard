import model from "../../node_modules/webxtract/dist/tiny.bin";

export function readFileSync(path: string | URL): Uint8Array {
  if (!String(path).endsWith("tiny.bin")) {
    throw new Error("Only the bundled webxtract model is readable in this Worker");
  }
  return Buffer.from(model);
}
