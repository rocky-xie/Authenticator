import { expect } from "chai";
import {
  getMatchedEntries,
  getSiteNameFromUrl,
  isMicrosoftIdentityHost,
} from "../utils";

function entry(issuer: string) {
  return { issuer } as OTPEntryInterface;
}

describe("smart autofill site matching", () => {
  it("recognizes Microsoft global and China identity hosts", () => {
    expect(isMicrosoftIdentityHost("login.microsoftonline.com")).to.equal(true);
    expect(isMicrosoftIdentityHost("login.chinacloudapi.cn")).to.equal(true);
    expect(
      isMicrosoftIdentityHost("login.partner.microsoftonline.cn"),
    ).to.equal(true);
    expect(isMicrosoftIdentityHost("example.com")).to.equal(false);
  });

  it("matches Microsoft issuers on the shared China login endpoint", () => {
    const site = getSiteNameFromUrl(
      "登录",
      "https://login.chinacloudapi.cn/common/oauth2/authorize",
    );
    expect(
      getMatchedEntries(site, [entry("Microsoft:alice@example.cn")]),
    ).to.have.length(1);
  });

  it("does not treat unrelated issuers as Microsoft", () => {
    const site = getSiteNameFromUrl(
      "Sign in",
      "https://login.microsoftonline.com/common/oauth2/authorize",
    );
    expect(getMatchedEntries(site, [entry("Example Bank")])).to.have.length(0);
  });

  it("ignores a forged page title on an unrelated domain", () => {
    expect(
      getMatchedEntries(
        getSiteNameFromUrl("GitHub sign in", "https://attacker.example"),
        [entry("GitHub")],
      ),
    ).to.have.length(0);
  });

  it("does not match an issuer on a different public domain", () => {
    expect(
      getMatchedEntries(
        getSiteNameFromUrl("GitHub", "https://github.example"),
        [entry("GitHub")],
      ),
    ).to.have.length(0);
    expect(
      getMatchedEntries(getSiteNameFromUrl(null, "https://github.com"), [
        entry("GitHub"),
      ]),
    ).to.have.length(1);
  });

  it("requires HTTPS even on a known host", () => {
    expect(
      getMatchedEntries(getSiteNameFromUrl("GitHub", "http://github.com"), [
        entry("GitHub"),
      ]),
    ).to.have.length(0);
  });

  it("checks explicit hostname bindings at domain boundaries", () => {
    const accounts = [entry("Example::login.example.com")];
    expect(
      getMatchedEntries(
        getSiteNameFromUrl(null, "https://login.example.com"),
        accounts,
      ),
    ).to.have.length(1);
    expect(
      getMatchedEntries(
        getSiteNameFromUrl(null, "https://login.example.com.attacker.example"),
        accounts,
      ),
    ).to.have.length(0);
    expect(
      getMatchedEntries(
        getSiteNameFromUrl("Example", "https://evil-login.example.com"),
        accounts,
      ),
    ).to.have.length(0);
  });

  it("honors explicit bindings before Microsoft aliases", () => {
    expect(
      getMatchedEntries(
        getSiteNameFromUrl(null, "https://login.microsoftonline.com"),
        [entry("Microsoft::login.example.com")],
      ),
    ).to.have.length(0);
  });
});
