# frozen_string_literal: true

# Homebrew formula for the Selucus/homebrew-tap repository (Formula/groundcontrol.rb).
# Users install with:  brew install selucus/tap/groundcontrol
#
# It installs the published npm package, so publish to npm first. On each release, bump
# `url` and `sha256` (see docs/releasing.md):
#   curl -sL https://registry.npmjs.org/@selucus/groundcontrol/-/groundcontrol-X.Y.Z.tgz | shasum -a 256
# The release workflow also prints the sha256 of the tarball it built; they must match.
class Groundcontrol < Formula
  desc "Manage local dev servers: stable ports, nice localhost URLs, dashboard, MCP"
  homepage "https://github.com/Selucus/groundcontrol"
  url "https://registry.npmjs.org/@selucus/groundcontrol/-/groundcontrol-0.1.3.tgz"
  sha256 "e358c351845e1e9b9615a9d2b7becf1b37dc825d46eec48da098ab969dc3e19d"
  license "MIT"

  depends_on "caddy"
  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")

    # better-sqlite3 ships prebuilt binaries for every platform; keep only this one's
    # (brew audit rejects binaries for other architectures).
    os = OS.kernel_name.downcase
    arch = Hardware::CPU.intel? ? "x64" : Hardware::CPU.arch.to_s
    prebuilds = libexec/"lib/node_modules/@selucus/groundcontrol/node_modules/better-sqlite3/prebuilds"
    prebuilds.glob("*.node").each { |f| rm(f) if f.basename.to_s != "#{os}-#{arch}.node" }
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
