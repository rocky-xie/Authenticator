import { getCredentials } from "./models/credentials";

async function getCachedSecrets() {
  return (await chrome.storage.session.get([
    "cachedPassphrase",
    "cachedKeyId",
  ])) as { cachedPassphrase?: string | null; cachedKeyId?: string | null };
}
import { Encryption } from "./models/encryption";
import { EntryStorage, ManagedStorage } from "./models/storage";
import { Dropbox, Drive, OneDrive } from "./models/backup";
import {
  getSiteName,
  getMatchedEntries,
  getCurrentTab,
  getSiteNameFromUrl,
  okToInjectContentScript,
} from "./utils";
import { CodeState, OTPType } from "./models/otp";

import { getOTPAuthPerLineFromOPTAuthMigration } from "./models/migration";
import { createOAuthRequest, getOAuthCode } from "./models/oauth";
import { isChrome, isFirefox } from "./browser";
import { UserSettings } from "./models/settings";
import { parseOTPAuthURI } from "./models/otpauth-uri";

let contentTab: chrome.tabs.Tab | undefined;

const SMART_AUTOFILL_SCRIPT_ID = "authenticator-smart-autofill-v1";
const LEGACY_SMART_AUTOFILL_SCRIPT_IDS = ["authenticator-smart-autofill-v9"];
const SMART_AUTOFILL_ORIGINS = ["http://*/*", "https://*/*"];

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleRuntimeMessage(message, sender).then(sendResponse, () =>
    sendResponse(false),
  );
  return true;
});

async function handleRuntimeMessage(
  message: Record<string, any>,
  sender: chrome.runtime.MessageSender,
) {
  if (message.action === "getSmartAutofillCandidates") {
    return getSmartAutofillCandidates(sender);
  }
  if (message.action === "getSmartAutofillCode") {
    return getSmartAutofillCode(sender, String(message.hash || ""));
  }
  if (message.action === "isSmartAutofillEnabled") {
    await UserSettings.updateItems();
    return UserSettings.items.smartAutofill === true;
  }
  // Content scripts may only request codes for their own page or finish an
  // explicitly initiated scan. They cannot change locks, keys or permissions.
  const isExtensionPage = sender.url?.startsWith(chrome.runtime.getURL(""));
  if (!isExtensionPage && !["getCapture", "getTotp"].includes(message.action)) {
    return false;
  }
  if (
    !isExtensionPage &&
    (!sender.tab || sender.tab.id !== contentTab?.id || sender.frameId !== 0)
  ) {
    return false;
  }
  if (message.action === "configureSmartAutofill") {
    return configureSmartAutofill(message.enabled === true);
  }
  if (message.action === "refreshSmartAutofillRegistration") {
    return restoreSmartAutofillRegistration();
  }

  await UserSettings.updateItems();

  if (message.action === "getCapture") {
    if (!sender.tab) {
      return;
    }
    const url = await getCapture(sender.tab);
    if (contentTab && contentTab.id) {
      message.info.url = url;
      chrome.tabs.sendMessage(contentTab.id, {
        action: "sendCaptureUrl",
        info: message.info,
      });
    }
  } else if (message.action === "getTotp") {
    getTotp(message.info);
  } else if (message.action === "cachePassphrase") {
    chrome.storage.session.set({
      cachedPassphrase: message.value,
      cachedKeyId: message.keyId,
    });
    chrome.alarms.clear("autolock");
    setAutolock();
  } else if (["dropbox", "drive", "onedrive"].indexOf(message.action) > -1) {
    return getBackupToken(message.action as "dropbox" | "drive" | "onedrive");
  } else if (message.action === "lock") {
    await lockSession();
  } else if (message.action === "resetAutolock") {
    chrome.alarms.clear("autolock");
    setAutolock();
  } else if (message.action === "updateContentTab") {
    contentTab = message.data;
  } else if (message.action === "updateContextMenu") {
    updateContextMenu();
  }

  // https://stackoverflow.com/a/56483156
  return true;
}

async function lockSession() {
  await chrome.storage.session.set({
    cachedPassphrase: null,
    cachedKeyId: null,
  });
  await chrome.alarms.clear("autolock");
  if (contentTab && contentTab.id) {
    void chrome.tabs
      .sendMessage(contentTab.id, { action: "stopCapture" })
      .catch(() => {});
  }
  await chrome.runtime.sendMessage({ action: "sessionLocked" }).catch(() => {});
  await chrome.runtime.sendMessage({ action: "stopImport" }).catch(() => {});
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "autolock") {
    void lockSession();
  }
});

async function getCapture(tab: chrome.tabs.Tab) {
  const dataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, {
    format: "png",
  });

  return dataUrl;
}

async function getTotp(text: string, silent = false) {
  if (!contentTab || !contentTab.id || !text) {
    return false;
  }
  const id = contentTab.id;

  if (text.indexOf("otpauth://") !== 0) {
    if (text.indexOf("otpauth-migration://") === 0) {
      const otpUrls = getOTPAuthPerLineFromOPTAuthMigration(text);
      if (otpUrls.length === 0) {
        !silent && chrome.tabs.sendMessage(id, { action: "errorenc" });
        return false;
      }

      const getTotpPromises: Array<Promise<boolean>> = [];
      for (const otpUrl of otpUrls) {
        getTotpPromises.push(getTotp(otpUrl, true));
      }

      const getTotpResults = await Promise.allSettled(getTotpPromises);
      const failedCount = getTotpResults.filter((res) => !res).length;
      if (failedCount === otpUrls.length) {
        !silent && chrome.tabs.sendMessage(id, { action: "migrationfail" });
        return false;
      }

      if (failedCount > 0) {
        !silent &&
          chrome.tabs.sendMessage(id, { action: "migrationpartlyfail" });
        return true;
      }

      !silent && chrome.tabs.sendMessage(id, { action: "migrationsuccess" });
      return true;
    } else if (text === "error decoding QR Code") {
      !silent && chrome.tabs.sendMessage(id, { action: "errorqr" });
      return false;
    } else {
      !silent && chrome.tabs.sendMessage(id, { action: "text", text });
      return true;
    }
  } else {
    const parsed = parseOTPAuthURI(text);
    if (!parsed) {
      !silent && chrome.tabs.sendMessage(id, { action: "errorqr" });
      return false;
    } else {
      const { account, algorithm, counter, digits, issuer, period, secret } =
        parsed;
      const type = parsed.type;
      const { cachedPassphrase = "", cachedKeyId = "" } =
        await getCachedSecrets();
      {
        const encryption = new Encryption(
          cachedPassphrase || "",
          cachedKeyId || "",
        );
        const hash = crypto.randomUUID();
        const entryData: { [hash: string]: RawOTPStorage } = {};
        entryData[hash] = {
          account,
          hash,
          issuer,
          secret,
          type,
          encrypted: false,
          index: 0,
          counter,
          pinned: false,
        };
        if (period) {
          entryData[hash].period = period;
        }
        if (digits) {
          entryData[hash].digits = digits;
        }
        if (algorithm) {
          entryData[hash].algorithm = algorithm;
        }
        if (
          // If the entries are encrypted and we aren't unlocked, error.
          (await EntryStorage.hasEncryptionKey()) !==
          encryption.getEncryptionStatus()
        ) {
          !silent && chrome.tabs.sendMessage(id, { action: "errorenc" });
          return false;
        }
        await EntryStorage.import(encryption, entryData);
        !silent && chrome.tabs.sendMessage(id, { action: "added", account });
        return true;
      }
    }
  }
}

async function getBackupToken(service: "dropbox" | "drive" | "onedrive") {
  const credentials = getCredentials()[service];
  if (!credentials.client_id) {
    return false;
  }
  if (isChrome && service === "drive") {
    const token = await chrome.identity.getAuthToken({
      interactive: true,
      scopes: ["https://www.googleapis.com/auth/drive.file"],
    });
    const value = typeof token === "string" ? token : token?.token;
    if (!value) return false;
    UserSettings.items.driveToken = value;
    await UserSettings.commitItems();
    await uploadBackup(service);
    return true;
  }

  // Each browser provides its own redirect. Never send authorization codes
  // through the former maintainer's website.
  const redirectUri = chrome.identity.getRedirectURL();
  const endpoints = {
    dropbox: [
      "https://www.dropbox.com/oauth2/authorize",
      "https://api.dropboxapi.com/oauth2/token",
      "",
    ],
    drive: [
      "https://accounts.google.com/o/oauth2/v2/auth",
      "https://www.googleapis.com/oauth2/v4/token",
      "https://www.googleapis.com/auth/drive.file",
    ],
    onedrive: [
      "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
      "https://login.microsoftonline.com/common/oauth2/v2.0/token",
      "https://graph.microsoft.com/Files.ReadWrite.AppFolder https://graph.microsoft.com/User.Read offline_access",
    ],
  };
  const [authorizeEndpoint, tokenEndpoint, scope] = endpoints[service];
  const request = await createOAuthRequest(
    authorizeEndpoint,
    credentials.client_id,
    redirectUri,
    scope,
  );
  if (service === "drive") {
    request.url.searchParams.set("access_type", "offline");
    request.url.searchParams.set("prompt", "consent");
  }
  const callback = await chrome.identity.launchWebAuthFlow({
    url: request.url.href,
    interactive: true,
  });
  if (!callback) return false;
  const code = getOAuthCode(callback, redirectUri, request.state);
  const response = await fetch(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: credentials.client_id,
      code,
      code_verifier: request.verifier,
      redirect_uri: redirectUri,
      grant_type: "authorization_code",
    }).toString(),
    credentials: "omit",
  });
  if (!response.ok) return false;
  const result = await response.json();
  if (typeof result.access_token !== "string") return false;
  await UserSettings.updateItems();
  if (service === "dropbox") {
    UserSettings.items.dropboxToken = result.access_token;
  } else if (service === "drive") {
    UserSettings.items.driveToken = result.access_token;
    UserSettings.items.driveRefreshToken = result.refresh_token;
  } else {
    UserSettings.items.oneDriveToken = result.access_token;
    UserSettings.items.oneDriveRefreshToken = result.refresh_token;
  }
  await UserSettings.commitItems();
  await uploadBackup(service);
  return true;
}

async function uploadBackup(service: string) {
  const { cachedPassphrase = "", cachedKeyId = "" } = await getCachedSecrets();
  const encryption = new Encryption(cachedPassphrase || "", cachedKeyId || "");

  switch (service) {
    case "dropbox":
      await new Dropbox().upload(encryption);
      break;

    case "drive":
      await new Drive().upload(encryption);
      break;

    case "onedrive":
      await new OneDrive().upload(encryption);
      break;

    default:
      break;
  }
}

chrome.commands.onCommand.addListener(async (command: string) => {
  const { cachedPassphrase, cachedKeyId } = await getCachedSecrets();

  let tab: chrome.tabs.Tab | undefined;

  switch (command) {
    case "scan-qr":
      if (cachedPassphrase === null || cachedPassphrase === undefined) {
        return;
      }

      tab = await getCurrentTab();
      if (okToInjectContentScript(tab)) {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["/dist/content.js"],
        });
        await chrome.scripting.insertCSS({
          target: { tabId: tab.id },
          files: ["/css/content.css"],
        });

        contentTab = tab;
        chrome.tabs.sendMessage(tab.id, { action: "capture" });
      }
      break;

    case "autofill":
      tab = await getCurrentTab();
      if (okToInjectContentScript(tab)) {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["/dist/content.js"],
        });
        await chrome.scripting.insertCSS({
          target: { tabId: tab.id },
          files: ["/css/content.css"],
        });

        contentTab = tab;

        const siteName = await getSiteName();
        const entries = await EntryStorage.get();
        const matchedEntries = getMatchedEntries(siteName, entries);

        if (matchedEntries && matchedEntries.length === 1) {
          const entry = matchedEntries[0];
          const encryption = new Encryption(
            cachedPassphrase || "",
            cachedKeyId || "",
          );
          entry.applyEncryption(encryption);

          if (
            entry.code !== CodeState.Encrypted &&
            entry.code !== CodeState.Invalid
          ) {
            chrome.tabs.sendMessage(tab.id, {
              action: "pastecode",
              code: matchedEntries[0].code,
            });
          }
        }
      }
      break;

    default:
      break;
  }

  // https://stackoverflow.com/a/56483156
  return true;
});

async function setAutolock() {
  const enforcedAutolock = Number(
    await ManagedStorage.get("enforceAutolock", false),
  );

  if (enforcedAutolock && enforcedAutolock > 0) {
    chrome.alarms.create("autolock", { delayInMinutes: enforcedAutolock });
    return;
  }

  // Set default autolock value
  if (UserSettings.items.autolock === undefined) {
    UserSettings.items.autolock = 30;
  }

  if (Number(UserSettings.items.autolock) > 0) {
    chrome.alarms.create("autolock", {
      delayInMinutes: Number(UserSettings.items.autolock),
    });
  }
}

async function updateContextMenu() {
  chrome.permissions.contains(
    {
      permissions: ["contextMenus"],
    },
    (result) => {
      if (result) {
        if (UserSettings.items.enableContextMenu === true) {
          chrome.contextMenus.removeAll();
          chrome.contextMenus.create({
            id: "otpContextMenu",
            title: chrome.i18n.getMessage("extName"),
            contexts: ["all"],
          });
          chrome.contextMenus.onClicked.addListener((info, tab) => {
            let popupUrl = "view/popup.html?popup=true";
            if (tab && tab.url && tab.title) {
              popupUrl +=
                "&url=" +
                encodeURIComponent(tab.url) +
                "&title=" +
                encodeURIComponent(tab.title);
            }
            let windowType;
            if (isFirefox) {
              windowType = "detached_panel";
            } else {
              windowType = "panel";
            }
            chrome.windows.create({
              url: chrome.runtime.getURL(popupUrl),
              type: windowType as chrome.windows.CreateType,
              height: 400,
              width: 320,
            });

            // https://stackoverflow.com/a/56483156
            return true;
          });
        } else {
          chrome.contextMenus.removeAll();
        }
      }
    },
  );
}

updateContextMenu();

async function getSmartAutofillCandidates(
  sender: chrome.runtime.MessageSender,
) {
  const context = await getSmartAutofillContext(sender);
  if ("error" in context) {
    return context;
  }
  return {
    candidates: context.entries.map((entry) => ({
      hash: entry.hash,
      label:
        [entry.issuer.split("::")[0], entry.account]
          .filter(Boolean)
          .join(" — ") || chrome.i18n.getMessage("extShortName"),
    })),
  };
}

async function getSmartAutofillCode(
  sender: chrome.runtime.MessageSender,
  hash: string,
) {
  const context = await getSmartAutofillContext(sender);
  if ("error" in context) {
    return context;
  }
  const entry = context.entries.find((candidate) => candidate.hash === hash);
  if (!entry) {
    return { error: "missing" };
  }

  const encryptedVault = await EntryStorage.hasEncryptionKey();
  const { cachedPassphrase = "", cachedKeyId = "" } = await getCachedSecrets();
  if (encryptedVault && !cachedPassphrase) {
    return { error: "locked" };
  }
  entry.applyEncryption(
    new Encryption(cachedPassphrase || "", cachedKeyId || ""),
  );
  entry.generate();
  if (entry.code === CodeState.Encrypted) {
    return { error: "locked" };
  }
  if (entry.code === CodeState.Invalid || !/^\d{6,8}$/.test(entry.code)) {
    return { error: "missing" };
  }
  return { code: entry.code };
}

async function getSmartAutofillContext(sender: chrome.runtime.MessageSender) {
  await UserSettings.updateItems();
  if (UserSettings.items.smartAutofill !== true) {
    return { error: "disabled" as const };
  }

  const pageUrl = sender.url || sender.tab?.url || "";
  if (!sender.tab || sender.frameId !== 0 || !/^https:\/\//i.test(pageUrl)) {
    return { error: "missing" as const };
  }

  const storedEntries = await EntryStorage.get();
  const { cachedPassphrase = "", cachedKeyId = "" } = await getCachedSecrets();
  if (
    !cachedPassphrase &&
    storedEntries.some((entry) => entry.secret === null)
  ) {
    return { error: "locked" as const };
  }
  const encryption = new Encryption(cachedPassphrase || "", cachedKeyId || "");
  for (const entry of storedEntries) {
    entry.applyEncryption(encryption);
  }
  const entries = storedEntries.filter(
    (entry) =>
      entry.secret !== null &&
      (entry.type === OTPType.totp || entry.type === OTPType.hex),
  );
  const title =
    sender.tab?.title?.replace(/[^a-z0-9]/gi, "").toLowerCase() || null;
  const matches = getMatchedEntries(
    getSiteNameFromUrl(title, pageUrl),
    entries,
  );

  return { entries: matches || [] };
}

async function configureSmartAutofill(enabled: boolean) {
  for (const tab of await chrome.tabs.query({})) {
    if (tab.id !== undefined) {
      void chrome.tabs
        .sendMessage(tab.id, {
          action: "smartAutofillChanged",
        })
        .catch(() => {});
    }
  }
  if (!chrome.scripting?.registerContentScripts) {
    return false;
  }

  try {
    await chrome.scripting.unregisterContentScripts({
      ids: [SMART_AUTOFILL_SCRIPT_ID, ...LEGACY_SMART_AUTOFILL_SCRIPT_IDS],
    });
  } catch {
    // The script was not registered yet.
  }

  if (!enabled) {
    return true;
  }

  const hasBroadAccess = await chrome.permissions.contains({
    origins: SMART_AUTOFILL_ORIGINS,
  });
  if (!hasBroadAccess) {
    // Microsoft global and China login pages are statically declared in the
    // manifest and remain available without broad site access.
    return true;
  }

  await chrome.scripting.registerContentScripts([
    {
      id: SMART_AUTOFILL_SCRIPT_ID,
      matches: SMART_AUTOFILL_ORIGINS,
      js: ["dist/smart-autofill.js"],
      runAt: "document_idle",
      allFrames: false,
      persistAcrossSessions: true,
    },
  ]);

  const tab = await getCurrentTab();
  if (tab && okToInjectContentScript(tab)) {
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ["/dist/smart-autofill.js"],
      });
    } catch {
      // Restricted browser pages and frames cannot be scripted.
    }
  }
  return true;
}

async function restoreSmartAutofillRegistration() {
  await UserSettings.updateItems();
  await configureSmartAutofill(UserSettings.items.smartAutofill === true);
}

chrome.runtime.onInstalled.addListener(() => {
  void restoreSmartAutofillRegistration();
});
chrome.runtime.onStartup.addListener(() => {
  void restoreSmartAutofillRegistration();
});
void restoreSmartAutofillRegistration();

// Only extension pages and the worker need access to stored accounts/tokens.
// Content scripts receive narrowly scoped messages instead.
for (const area of [chrome.storage.local, chrome.storage.sync]) {
  void area.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
}
