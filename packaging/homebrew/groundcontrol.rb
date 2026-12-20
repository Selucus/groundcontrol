# frozen_string_literal: true

# Homebrew formula for the Selucus/homebrew-tap repository (Formula/groundcontrol.rb).
# Users install with:  brew install selucus/tap/groundcontrol
#
# It installs the published npm package, so publish to npm first. On each release, bump
# `url` and `sha256` (see docs/releasing.md):
#   curl -sL https://registry.npmjs.org/groundcontrol/-/groundcontrol-X.Y.Z.tgz | shasum -a 256
# The release workflow also prints the sha256 of the tarball it built; they must match.
class Groundcontrol < Formula
  desc "Manage local dev servers: stable ports, nice localhost URLs, dashboard, MCP"
  homepage "https://github.com/Selucus/groundcontrol"
  url "https://registry.npmjs.org/groundcontrol/-/groundcontrol-0.1.0.tgz"
  # TODO(release): replace with the sha256 of the published tarball (command above).
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "MIT"

  depends_on "caddy"
  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  def caveats
    <<~EOS
      Finish setting up Ground Control (config, background service, Caddy, HTTPS):
        gctl setup

      After `brew upgrade groundcontrol`, restart the background service:
        gctl core restart
      After a major `brew upgrade node`, reinstall (better-sqlite3 is a native module):
        brew reinstall groundcontrol
    EOS
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/gctl --version")
    assert_match version.to_s, shell_output("#{bin}/groundcontrol --version")
  end
end
