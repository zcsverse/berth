import { describe, expect, it } from "vitest"
import { parseGithubRemote } from "../../private/github-sidebar.js"

describe("gh github-sidebar", () => {
  it("parses HTTPS, SSH and ssh:// GitHub remote URLs", () => {
    expect(parseGithubRemote("https://github.com/zqverse0/berth.git")).toBe(
      "zqverse0/berth"
    )
    expect(parseGithubRemote("https://github.com/zqverse0/berth/")).toBe(
      "zqverse0/berth"
    )
    expect(parseGithubRemote("git@github.com:zqverse0/berth-plugins.git")).toBe(
      "zqverse0/berth-plugins"
    )
    expect(
      parseGithubRemote("ssh://git@github.com/octocat/hello.world.git")
    ).toBe("octocat/hello.world")
    expect(parseGithubRemote("https://gitlab.com/org/repo.git")).toBeNull()
    expect(parseGithubRemote("")).toBeNull()
  })
})
