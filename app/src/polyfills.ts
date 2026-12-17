// web3.js and the MagicBlock SDK use Node's Buffer at module load.
import { Buffer } from "buffer";
globalThis.Buffer ??= Buffer;
