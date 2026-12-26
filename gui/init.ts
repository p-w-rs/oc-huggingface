// oc-huggingface in OpenCode Desktop: the Hugging Face tab of Settings › Accounts (the page itself is shared; see accounts.ts).
import plugin from "@opencode/plugin"
import { setupAccounts } from "./accounts"

export default plugin.defineWindow(ctx => {
  setupAccounts(ctx, { service: "huggingface", rpcId: "oc-huggingface.admin", title: "Hugging Face", icon: "box" })
})
