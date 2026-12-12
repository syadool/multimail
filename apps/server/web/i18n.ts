const ja = {
  title: "multimail にサインイン",
  signIn: "パスキーでサインイン",
  newHere: "はじめて使う方",
  displayName: "表示名",
  displayNameHint: "端末の一覧などに表示されます。あとで変更できます。",
  create: "パスキーを作成して登録",
  working: "パスキーの確認を待っています…",
  redirecting: "サインインしました。アプリに戻っています…",
  addTitle: "パスキーを追加",
  addLead: "この multimail アカウントに、別のパスキーを追加します。",
  add: "パスキーを追加",
  added: "パスキーを追加しました。このページを閉じて、アプリに戻ってください。",
  openFromApp: "このページは multimail アプリの「サインイン」から開いてください。",
  unsupported: "このブラウザはパスキーに対応していません。別のブラウザで開いてください。",
  cancelled: "パスキーの操作がキャンセルされました。もう一度お試しください。",
  failed: "うまくいきませんでした。もう一度お試しください。",
  expired: "有効期限が切れました。アプリからもう一度開いてください。",
  nameRequired: "表示名を入力してください。",
  privacy: "パスキーの秘密鍵はこの端末やパスワードマネージャーから外に出ません。",
};
type Strings = typeof ja;

const en: Strings = {
  title: "Sign in to multimail",
  signIn: "Sign in with a passkey",
  newHere: "New to multimail?",
  displayName: "Display name",
  displayNameHint: "Shown in your device list. You can change it later.",
  create: "Create a passkey and sign up",
  working: "Waiting for your passkey…",
  redirecting: "Signed in. Returning to the app…",
  addTitle: "Add a passkey",
  addLead: "Add another passkey to this multimail account.",
  add: "Add passkey",
  added: "Passkey added. You can close this page and return to the app.",
  openFromApp: "Open this page from “Sign in” in the multimail app.",
  unsupported: "This browser does not support passkeys. Try another browser.",
  cancelled: "The passkey prompt was cancelled. Please try again.",
  failed: "Something went wrong. Please try again.",
  expired: "This link has expired. Open it again from the app.",
  nameRequired: "Enter a display name.",
  privacy: "Your passkey's private key never leaves this device or your password manager.",
};

export const locale: "ja" | "en" = navigator.language.toLowerCase().startsWith("ja") ? "ja" : "en";
export const t: Strings = locale === "ja" ? ja : en;
