"use strict";

// Exercises the real worker and popup in a disposable profile. Synthetic
// websites are fulfilled locally; no OTP data is sent to a remote service.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const puppeteer = require("puppeteer");
const CryptoJS = require("crypto-js");

async function run() {
  const temp = fs.mkdtempSync(
    path.join(os.tmpdir(), "authenticator-security-"),
  );
  const extension = path.join(temp, "extension");
  fs.cpSync(path.resolve(__dirname, "../release/chrome"), extension, {
    recursive: true,
  });
  const manifestPath = path.join(extension, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const origins = [
    "https://github.com/*",
    "http://github.com/*",
    "https://attacker.example/*",
  ];
  manifest.host_permissions = origins;
  manifest.content_scripts = [
    {
      matches: origins,
      js: ["dist/smart-autofill.js"],
      run_at: "document_idle",
    },
  ];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  let browser;
  try {
    browser = await puppeteer.launch({
      executablePath: process.env.PUPPETEER_EXEC_PATH || "/usr/bin/chromium",
      headless: false,
      protocolTimeout: 15000,
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        "--no-sandbox",
        `--disable-extensions-except=${extension}`,
        `--load-extension=${extension}`,
      ],
    });
    const target = await browser.waitForTarget(
      (t) => t.type() === "service_worker",
    );
    const worker = await target.worker();
    const extensionId = new URL(target.url()).hostname;
    const popupUrl = `chrome-extension://${extensionId}/view/popup.html`;
    const network = [];
    const cdp = await target.createCDPSession();
    await cdp.send("Network.enable");
    cdp.on("Network.requestWillBeSent", ({ request }) => {
      if (/^https?:/.test(request.url)) network.push(request.url);
    });
    const popups = [await browser.newPage(), await browser.newPage()];
    for (const popup of popups) {
      popup.on("pageerror", (error) => console.error("Popup error:", error));
      popup.on("request", (request) => {
        if (/^https?:/.test(request.url())) network.push(request.url());
      });
      await popup.goto(popupUrl);
      await popup.waitForSelector("#authenticator .header");
    }
    const location = await worker.evaluate(
      async () =>
        (await chrome.storage.local.get("UserSettings")).UserSettings
          .storageLocation,
    );
    assert.equal(location, "local");
    assert.deepEqual(network, []);
    console.log(
      "PASS: fresh popups use local storage without outbound requests",
    );

    const hash = "9efeb5f4-7548-43b4-9c89-0ba52e6f4a8c";
    const keyId = "synthetic-key";
    const passphrase = "synthetic-unlocked-key";
    const data = CryptoJS.AES.encrypt(
      JSON.stringify({
        dataType: "OTPStorage",
        type: "totp",
        encrypted: true,
        hash,
        index: 0,
        issuer: "GitHub",
        account: "security-regression",
        secret: "JBSWY3DPEHPK3PXP",
      }),
      passphrase,
    ).toString();
    await worker.evaluate(
      async ({ hash, keyId, data }) => {
        await chrome.storage.local.set({
          UserSettings: { storageLocation: "local", smartAutofill: true },
          [hash]: { dataType: "EncOTPStorage", data, keyId, index: 0 },
          [keyId]: {
            dataType: "Key",
            id: keyId,
            salt: "synthetic",
            hash: "synthetic",
            version: 3,
          },
        });
      },
      { hash, keyId, data },
    );

    async function website(url) {
      const page = await browser.newPage();
      await page.setRequestInterception(true);
      page.on("request", (request) =>
        request.respond({
          contentType: "text/html",
          body: '<title>GitHub sign in</title><input autocomplete="one-time-code" style="width:200px;height:40px;margin:50px">',
        }),
      );
      await page.goto(url);
      await page.waitForSelector("[data-authenticator-smart-autofill]");
      return page;
    }
    async function message(page, action, extra = {}) {
      const tabId = await worker.evaluate(
        async (url) =>
          (await chrome.tabs.query({})).find((tab) => tab.url === url).id,
        page.url(),
      );
      return worker.evaluate(
        async ({ tabId, action, extra }) => {
          const [result] = await chrome.scripting.executeScript({
            target: { tabId },
            func: (payload) => chrome.runtime.sendMessage(payload),
            args: [{ action, ...extra }],
          });
          return result.result;
        },
        { tabId, action, extra },
      );
    }
    const github = await website("https://github.com/security-regression");
    assert.equal(
      (await message(github, "getSmartAutofillCandidates")).error,
      "locked",
    );
    assert.equal(
      await message(github, "cachePassphrase", { value: "attacker", keyId }),
      false,
    );
    const storageBlocked = await worker.evaluate(async (url) => {
      const tab = (await chrome.tabs.query({})).find(
        (item) => item.url === url,
      );
      const [result] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async () => {
          try {
            await chrome.storage.local.get();
            return false;
          } catch {
            return true;
          }
        },
      });
      return result.result;
    }, github.url());
    assert.equal(storageBlocked, true);
    console.log(
      "PASS: locked accounts and stored secrets are inaccessible to content scripts",
    );

    let importer;
    async function unlock() {
      await worker.evaluate(
        async ({ passphrase, keyId }) =>
          chrome.storage.session.set({
            cachedPassphrase: passphrase,
            cachedKeyId: keyId,
          }),
        { passphrase, keyId },
      );
      for (const popup of popups) {
        await popup.reload();
        await popup.waitForSelector(".entry");
      }
      if (importer) {
        await importer.reload();
        await importer.waitForFunction(
          () =>
            document
              .querySelector("#import")
              ?.__vue_app__?.config.globalProperties.$encryption.getEncryptionStatus(),
          { polling: 100 },
        );
      }
    }
    await unlock();
    importer = await browser.newPage();
    await importer.bringToFront();
    await importer.goto(popupUrl.replace("popup.html", "import.html"));
    await importer.waitForFunction(
      () =>
        document
          .querySelector("#import")
          ?.__vue_app__?.config.globalProperties.$encryption.getEncryptionStatus(),
      { polling: 100 },
    );
    console.log("PASS: import page opens with an unlocked encrypted account");
    const candidates = await message(github, "getSmartAutofillCandidates");
    assert.equal(candidates.candidates.length, 1);
    assert.equal(candidates.candidates[0].hash, hash);
    assert.equal("secret" in candidates.candidates[0], false);
    await github.bringToFront();
    await github.click("[data-authenticator-smart-autofill]");
    await github.waitForFunction(() =>
      /^\d{6}$/.test(document.querySelector("input").value),
    );
    const attacker = await website(
      "https://attacker.example/security-regression",
    );
    assert.deepEqual(
      (await message(attacker, "getSmartAutofillCandidates")).candidates,
      [],
    );
    assert.equal(
      (await message(attacker, "getSmartAutofillCode", { hash })).error,
      "missing",
    );
    const insecure = await website("http://github.com/security-regression");
    assert.equal(
      (await message(insecure, "getSmartAutofillCandidates")).error,
      "missing",
    );
    console.log(
      "PASS: encrypted-account fill works; forged titles and HTTP cannot obtain codes",
    );

    async function verifyLocked() {
      for (const popup of popups) {
        await popup.bringToFront();
        await popup.waitForSelector('input[type="password"]', {
          visible: true,
        });
        assert.equal(await popup.$(".entry"), null);
        assert.equal(
          (await popup.content()).includes("security-regression"),
          false,
        );
      }
      assert.equal(
        await worker.evaluate(
          async () =>
            (await chrome.storage.session.get("cachedPassphrase"))
              .cachedPassphrase,
        ),
        null,
      );
      await importer.bringToFront();
      await importer.waitForFunction(
        () => {
          const globals =
            document.querySelector("#import")?.__vue_app__?.config
              .globalProperties;
          return (
            globals &&
            !globals.$encryption.getEncryptionStatus() &&
            globals.$entries.every((entry) => entry.secret === null)
          );
        },
        { polling: 100 },
      );
    }
    await popups[0].evaluate(() => {
      void chrome.runtime.sendMessage({ action: "lock" });
    });
    await verifyLocked();
    console.log(
      "PASS: manual lock clears both popup windows and the import page",
    );
    await unlock();
    await worker.evaluate(() =>
      chrome.alarms.create("autolock", { when: Date.now() + 1000 }),
    );
    await verifyLocked();
    console.log(
      "PASS: a real autolock alarm clears both popup windows and the import page",
    );
  } finally {
    if (browser) await browser.close();
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
