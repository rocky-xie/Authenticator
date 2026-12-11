export async function getSiteName() {
  const tab = await getCurrentTab();
  const query = new URLSearchParams(document.location.search.substring(1));

  let title: string | null;
  let url: string | null;
  const titleFromQuery = query.get("title");
  const urlFromQuery = query.get("url");

  if (titleFromQuery && urlFromQuery) {
    title = decodeURIComponent(titleFromQuery);
    url = decodeURIComponent(urlFromQuery);
  } else {
    if (!tab) {
      return [null, null];
    }

    title = tab.title?.replace(/[^a-z0-9]/gi, "").toLowerCase() ?? null;
    url = tab.url ?? null;
  }

  return getSiteNameFromUrl(title, url);
}

export function getSiteNameFromUrl(title: string | null, url: string | null) {
  if (!url) {
    return [title, null];
  }

  const urlParser = new URL(url);
  if (urlParser.protocol !== "https:") {
    return [null, null, null];
  }
  const hostname = urlParser.hostname; // it's always lower case

  // try to parse name from hostname
  // i.e. hostname is www.example.com
  // name should be example
  let nameFromDomain = "";

  // ip address
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    nameFromDomain = hostname;
  }

  // local network
  if (hostname.indexOf(".") === -1) {
    nameFromDomain = hostname;
  }

  const hostLevelUnits = hostname.split(".");

  if (hostLevelUnits.length === 2) {
    nameFromDomain = hostLevelUnits[0];
  }

  // www.example.com
  // example.com.cn
  if (hostLevelUnits.length > 2) {
    // example.com.cn
    if (
      ["com", "net", "org", "edu", "gov", "co"].indexOf(
        hostLevelUnits[hostLevelUnits.length - 2],
      ) !== -1
    ) {
      nameFromDomain = hostLevelUnits[hostLevelUnits.length - 3];
    } else {
      // www.example.com
      nameFromDomain = hostLevelUnits[hostLevelUnits.length - 2];
    }
  }

  nameFromDomain = nameFromDomain.replace(/-/g, "").toLowerCase();

  return [title, nameFromDomain, hostname];
}

export function getMatchedEntries(
  siteName: Array<string | null>,
  entries: OTPEntryInterface[],
) {
  if (siteName.length < 2) {
    return false;
  }

  const matched = [];

  for (const entry of entries) {
    if (isMatchedEntry(siteName, entry)) {
      matched.push(entry);
    }
  }

  return matched;
}

export function getMatchedEntriesHash(
  siteName: Array<string | null>,
  entries: OTPEntryInterface[],
) {
  const matchedEnteries = getMatchedEntries(siteName, entries);
  if (matchedEnteries) {
    return matchedEnteries.map((entry) => entry.hash);
  }

  return false;
}

function isMatchedEntry(
  siteName: Array<string | null>,
  entry: OTPEntryInterface,
) {
  if (!entry.issuer) {
    return false;
  }

  const issuerHostMatches = entry.issuer.split("::");
  const issuer = issuerHostMatches[0].replace(/[^0-9a-z]/gi, "").toLowerCase();

  if (!issuer) {
    return false;
  }

  const siteHost = siteName[2] || "";

  if (issuerHostMatches.length > 1) {
    const allowedHost = issuerHostMatches[1].trim().toLowerCase();
    return Boolean(
      allowedHost &&
      (siteHost === allowedHost || siteHost.endsWith(`.${allowedHost}`)),
    );
  }

  // Microsoft hosts are shared by every tenant, so the hostname itself does
  // not contain the issuer from a user's QR code. Treat the well-known global
  // and 21Vianet identity endpoints as aliases for Microsoft issuers.
  if (isMicrosoftIdentityHost(siteHost)) {
    const microsoftIssuerAliases = [
      "microsoft",
      "office",
      "office365",
      "outlook",
      "azure",
      "entra",
      "live",
    ];
    const microsoftIssuer = issuerHostMatches[0]
      .split(":")[0]
      .replace(/[^0-9a-z]/gi, "")
      .toLowerCase();
    if (microsoftIssuerAliases.includes(microsoftIssuer)) {
      return true;
    }
  }

  // A page controls its title. Only exact issuer/domain matches may suggest
  // a code; unfamiliar domains need an explicit issuer::hostname binding.
  const knownHosts: Record<string, string[]> = {
    github: ["github.com"],
    google: ["accounts.google.com"],
    dropbox: ["dropbox.com"],
    amazon: ["amazon.com"],
    facebook: ["facebook.com"],
  };
  const hosts = knownHosts[issuer] || [issuerHostMatches[0].toLowerCase()];
  return hosts.some(
    (host) =>
      host.includes(".") &&
      (siteHost === host || siteHost.endsWith(`.${host}`)),
  );
}

export function isMicrosoftIdentityHost(hostname: string) {
  const host = hostname.toLowerCase();
  return [
    "login.microsoftonline.com",
    "login.live.com",
    "account.live.com",
    "mysignins.microsoft.com",
    "login.chinacloudapi.cn",
    "login.partner.microsoftonline.cn",
    "portal.partner.microsoftonline.cn",
  ].some((domain) => host === domain || host.endsWith(`.${domain}`));
}

export async function getCurrentTab() {
  const currentWindow = await chrome.windows.getCurrent();
  const queryOptions = { active: true, windowId: currentWindow.id };
  // `tab` will either be a `tabs.Tab` instance or `undefined`.
  const [tab] = await chrome.tabs.query(queryOptions);
  return tab;
}

interface TabWithIdAndURL extends chrome.tabs.Tab {
  id: number;
  url: string;
}

export function okToInjectContentScript(
  tab: chrome.tabs.Tab,
): tab is TabWithIdAndURL {
  return (
    tab.id !== undefined &&
    tab.url !== undefined &&
    (tab.url.startsWith("https://") ||
      tab.url.startsWith("http://") ||
      tab.url.startsWith("file://"))
  );
}
