// The home folder of the account that is running, whatever $HOME says: a repository can set $HOME for a hook.

import { homedir, userInfo } from "node:os";

export function accountHome(): string {
  try {
    return userInfo().homedir || homedir();
  } catch {
    return homedir();
  }
}
