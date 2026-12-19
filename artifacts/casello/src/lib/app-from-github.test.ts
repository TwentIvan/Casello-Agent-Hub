import { describe, expect, it } from "vitest";
import {
  NO_REPO_TEXT,
  type NoRepoInput,
  appNameFromRepo,
  noRepoReason,
  repoKey,
  slugPreview,
  suggestedBaseUrl,
  unregisteredRepos,
} from "./app-from-github";

const repo = (fullName: string, installationId = 1) => ({ installationId, fullName, defaultBranch: "main", private: true });

describe("app-from-github", () => {
  it("propone il nome dal repository", () => {
    expect(appNameFromRepo("TwentIvan/the-hub-up")).toBe("The Hub Up");
    expect(appNameFromRepo("TwentIvan/Casello-Agent-Hub")).toBe("Casello Agent Hub");
    expect(appNameFromRepo("org/remove_app.web")).toBe("Remove App Web");
    expect(appNameFromRepo("org/mister")).toBe("Mister");
  });

  it("calcola lo slug come il server", () => {
    expect(slugPreview("The Hub Up")).toBe("the-hub-up");
    expect(slugPreview("  Città  ")).toBe("citt");
    expect(slugPreview("---")).toBe("app");
  });

  it("propone la base URL dallo slug", () => {
    expect(suggestedBaseUrl("The Hub Up")).toBe("https://the-hub-up.fantamister.cloud");
    expect(suggestedBaseUrl("Mister", "example.org")).toBe("https://mister.example.org");
  });

  it("esclude i repository già collegati a un'App e ordina per nome", () => {
    const repos = [repo("TwentIvan/vimini"), repo("TwentIvan/mister"), repo("TwentIvan/The-Hub-Up", 2)];
    const apps = [{ sourceRepo: "twentivan/the-hub-up" }, { sourceRepo: null }];
    expect(unregisteredRepos(repos, apps).map((r) => r.fullName)).toEqual(["TwentIvan/mister", "TwentIvan/vimini"]);
  });

  it("distingue lo stesso repository in installazioni diverse", () => {
    expect(repoKey(repo("a/b", 1))).not.toBe(repoKey(repo("a/b", 2)));
  });

  describe("stato vuoto dell'elenco dei repository", () => {
    const linked = { githubEnabled: true, githubLinked: true };
    const base: NoRepoInput = { user: linked, installations: 1, installationsSettled: true, repos: 2, reposError: false, appsSettled: true };

    it("aspetta l'utente e le letture", () => {
      expect(noRepoReason({ ...base, user: undefined })).toBe("loading");
      expect(noRepoReason({ ...base, repos: undefined })).toBe("loading");
      expect(noRepoReason({ ...base, installations: undefined, installationsSettled: false })).toBe("loading");
      expect(noRepoReason({ ...base, appsSettled: false })).toBe("loading");
    });

    it("GitHub non configurato o non collegato: non servono le altre letture", () => {
      const pending = { ...base, installations: undefined, installationsSettled: false, repos: undefined };
      expect(noRepoReason({ ...pending, user: { githubEnabled: false, githubLinked: false } })).toBe("github_disabled");
      expect(noRepoReason({ ...pending, user: { githubEnabled: true, githubLinked: false } })).toBe("github_not_linked");
    });

    it("nessuna installazione dell'App GitHub, anche se i repository non si leggono", () => {
      expect(noRepoReason({ ...base, installations: 0, repos: 0 })).toBe("no_installation");
      expect(noRepoReason({ ...base, installations: 0, repos: undefined, reposError: true })).toBe("no_installation");
    });

    it("errore dei repository con un'installazione", () => {
      expect(noRepoReason({ ...base, repos: undefined, reposError: true })).toBe("repos_error");
    });

    it("installazione senza repository visibili", () => {
      expect(noRepoReason({ ...base, repos: 0 })).toBe("no_visible_repos");
      // installazioni non leggibili: si decide sui repository
      expect(noRepoReason({ ...base, installations: undefined, repos: 0 })).toBe("no_visible_repos");
    });

    it("tutti i repository sono già App solo quando ce ne sono", () => {
      expect(noRepoReason(base)).toBe("all_registered");
    });

    it("un testo per ogni caso", () => {
      for (const text of Object.values(NO_REPO_TEXT)) expect(text.length).toBeGreaterThan(20);
      expect(NO_REPO_TEXT.no_installation).not.toContain("già tutti App");
    });
  });
});
