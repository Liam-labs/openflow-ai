import { randomBytes } from 'node:crypto';
import ssh2 from 'ssh2';

const { utils } = ssh2;

/** True when the pair parses, matches, and a signature made with the private half verifies with the public half. */
export function keyWorks({ private: privateKey, public: publicKey }) {
  const priv = utils.parseKey(privateKey);
  const pub = utils.parseKey(publicKey);
  if (priv instanceof Error || pub instanceof Error) return false;
  if (!priv.getPublicSSH().equals(pub.getPublicSSH())) return false;
  const data = randomBytes(32);
  try {
    const signature = priv.sign(data);
    return !(signature instanceof Error) && pub.verify(data, signature) === true;
  } catch { return false; }
}

/** ssh2 now and then returns a broken ed25519 pair (about 4 in 1000), so every pair is tested before it is used. */
export function newKeyPair(generate = () => utils.generateKeyPairSync('ed25519', { comment: 'openflow-desktop' })) {
  for (let attempt = 0; attempt < 20; attempt++) {
    let pair;
    try { pair = generate(); } catch { continue; }
    if (keyWorks(pair)) return pair;
  }
  throw new Error('The app could not make a working SSH key.');
}
