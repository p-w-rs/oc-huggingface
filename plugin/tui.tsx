// oc-huggingface in the OpenCode TUI: /huggingface opens what Settings > Hugging Face shows in
// OpenCode Desktop: accounts, browser sign-in or a token in a masked field, permissions, export
// and import.
import { accountItems, accountSummary, define, newAccountItem, submenu } from "./tui-admin.js"
import { HuggingFaceRpc, inherited, type StateView } from "./rpc.js"

const LABELS: Record<string, string> = { read: "read & download", write: "upload & create", delete: "delete", spend: "Jobs & paid compute", admin: "settings & access", scripts: "token for scripts", manage: "edit account", remove: "remove account" }
const GROUPS: Record<string, readonly string[]> = { Hub: ["read", "write", "delete", "spend", "admin", "scripts"], Account: ["manage", "remove"] }

export default define<StateView>({
  id: "oc-huggingface.tui",
  title: "Hugging Face",
  slash: "huggingface",
  aliases: ["hf"],
  description: "Hugging Face accounts: sign-in, tokens, permissions",
  rpc: HuggingFaceRpc,
  bundle: true,
  menu: state => [
    ...state.accounts.map(account => submenu(account.id, accountSummary(account, account.orgs?.length ? `orgs ${account.orgs.join(", ")}` : undefined, account.tokenRole && `token ${account.tokenRole}`), "Accounts", () => accountItems(account, {
      signIn: account.auth === "browser", complete: true,
      ...(account.auth === "token" && { credential: { method: "setToken", field: "token", title: "a token", description: "a user access token from huggingface.co/settings/tokens" } }),
      setDefault: true, permissions: { groups: GROUPS, labels: LABELS }, inherited,
    }))),
    newAccountItem({ auth: "sign-in (browser or token)" }),
  ],
})
