import { expect } from "chai";
import sinon from "sinon";
import {
  BrowserStorage,
  EntryStorage,
  ManagedStorage,
} from "../models/storage";
import { UserSettings } from "../models/settings";
import { Encryption } from "../models/encryption";
import {
  getEncryptedCloudBackup,
  Dropbox,
  Drive,
  OneDrive,
} from "../models/backup";
import { createOAuthRequest, getOAuthCode } from "../models/oauth";
import { Accounts } from "../store/Accounts";
import { mount } from "@vue/test-utils";
import Vuex from "vuex";
import AddAccountPage from "../components/Popup/AddAccountPage.vue";
import { OTPType, OTPAlgorithm } from "../models/otp";

describe("security boundaries", () => {
  beforeEach(() => {
    UserSettings.items = {};
    sinon.stub(UserSettings, "updateItems").resolves();
    sinon.stub(UserSettings, "commitItems").resolves();
  });

  afterEach(() => {
    UserSettings.items = {};
  });

  it("uses local storage on a fresh install", async () => {
    sinon.stub(ManagedStorage, "get").resolves(undefined);
    for (const area of [chrome.storage.local, chrome.storage.sync]) {
      sinon.replace(area, "get", ((callback: (data: object) => void) => {
        if (typeof callback === "function") callback({});
        return Promise.resolve({});
      }) as typeof area.get);
    }
    await BrowserStorage.get();
    expect(UserSettings.items.storageLocation).to.equal("local");
  });

  it("refuses plaintext in an encrypted cloud export", async () => {
    sinon.stub(BrowserStorage, "get").resolves({
      synthetic: {
        dataType: "OTPStorage",
        hash: "synthetic",
        index: 0,
        type: "totp",
        encrypted: false,
        secret: "JBSWY3DPEHPK3PXP",
      },
    } as any);
    let failed = false;
    try {
      await EntryStorage.backupGetExport(new Encryption("key", "id"), true);
    } catch {
      failed = true;
    }
    expect(failed).to.equal(true);
  });

  it("encrypts a manually added account with the active key", async () => {
    const write = sinon.stub(BrowserStorage, "set").resolves();
    const encryption = new Encryption("synthetic-key", "key-id");
    const store = new Vuex.Store({
      modules: {
        accounts: {
          namespaced: true,
          state: {
            OTPType,
            OTPAlgorithm,
            defaultEncryption: "key-id",
            encryption: new Map([["key-id", encryption]]),
          },
          actions: { addCode() {} },
        },
        style: {
          namespaced: true,
          mutations: { hideInfo() {}, toggleEdit() {} },
        },
      },
    });
    const wrapper = mount(AddAccountPage, {
      global: { plugins: [store], mocks: { i18n: {} } },
    });
    await wrapper.setData({
      newAccount: { issuer: "GitHub", secret: "JBSWY3DPEHPK3PXP" },
    });
    await wrapper.vm.addNewAccount();
    const written = Object.values(write.firstCall.args[0])[0] as EncOTPStorage;
    expect(written.dataType).to.equal("EncOTPStorage");
    expect(written.keyId).to.equal("key-id");
    expect(JSON.stringify(written)).not.to.contain("JBSWY3DPEHPK3PXP");
    wrapper.unmount();
  });

  it("preserves encrypted ciphertext and its recovery metadata", async () => {
    sinon.stub(BrowserStorage, "get").resolves({
      synthetic: {
        dataType: "EncOTPStorage",
        data: "ciphertext",
        keyId: "id",
        index: 0,
      },
    } as any);
    sinon.stub(BrowserStorage, "getKeys").resolves([
      {
        dataType: "Key",
        id: "id",
        salt: "salt",
        hash: "verifier",
        version: 3,
      },
    ]);
    sinon.stub(EntryStorage, "hasEncryptionKey").resolves(true);
    const backup = JSON.parse(
      (await getEncryptedCloudBackup(new Encryption("key", "id")))!,
    );
    expect(backup.synthetic.data).to.equal("ciphertext");
    expect(backup.id.hash).to.equal("verifier");
  });

  it("makes no network request for cloud backup without an unlocked key", async () => {
    const xhr = sinon.spy(window, "XMLHttpRequest");
    for (const provider of [new Dropbox(), new Drive(), new OneDrive()]) {
      expect(await provider.upload(new Encryption("", ""))).to.equal(false);
    }
    expect(xhr.called).to.equal(false);
  });

  it("clears decrypted entries, encryption objects and export caches on lock", async () => {
    sinon.stub(EntryStorage, "hasEncryptionKey").resolves(false);
    sinon.stub(EntryStorage, "get").resolves([]);
    sinon.stub(BrowserStorage, "getKeys").resolves([]);
    const module = await new Accounts().getModule();
    const encryption = new Encryption("unlocked-key", "id");
    const entry = { secret: "synthetic", code: "123456" };
    const state = {
      ...module.state,
      entries: [entry],
      encryption: new Map([["id", encryption]]),
      exportData: { synthetic: entry },
      exportEncData: {},
      defaultEncryption: "id",
    };
    module.mutations!.clearSecrets(state as unknown as AccountsState);
    expect(entry.secret).to.equal(null);
    expect(entry.code).to.equal("");
    expect(encryption.getEncryptionStatus()).to.equal(false);
    expect(state.entries).to.have.length(0);
    expect(state.encryption.size).to.equal(0);
    expect(state.exportData).to.deep.equal({});
  });

  it("uses a fresh state and a PKCE challenge without exposing the verifier", async () => {
    const first = await createOAuthRequest(
      "https://provider.example/auth",
      "client",
      "https://extension.example/",
      "files",
    );
    const second = await createOAuthRequest(
      "https://provider.example/auth",
      "client",
      "https://extension.example/",
      "files",
    );
    expect(first.state).not.to.equal(second.state);
    expect(first.url.searchParams.get("code_challenge_method")).to.equal(
      "S256",
    );
    expect(first.url.href).not.to.contain(first.verifier);
    const callback = `https://extension.example/?code=synthetic&state=${first.state}`;
    expect(
      getOAuthCode(callback, "https://extension.example/", first.state),
    ).to.equal("synthetic");
    expect(() =>
      getOAuthCode(callback, "https://extension.example/", "wrong"),
    ).to.throw();
    expect(() =>
      getOAuthCode(
        callback.replace("extension.example", "attacker.example"),
        "https://extension.example/",
        first.state,
      ),
    ).to.throw();
  });
});
