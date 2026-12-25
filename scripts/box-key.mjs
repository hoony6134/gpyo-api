// 투표함 내부 호출 서명용 Ed25519 키 쌍을 만든다.
// BOX_SIGNING_KEY 는 gpyo-api 에, API_VERIFY_KEY 는 gpyo-box 에 넣는다.
import { ed25519 } from "@noble/curves/ed25519.js";

const hex = (b) => Buffer.from(b).toString("hex");
const secret = ed25519.utils.randomSecretKey();
console.log(`BOX_SIGNING_KEY=${hex(secret)}`);
console.log(`API_VERIFY_KEY=${hex(ed25519.getPublicKey(secret))}`);
