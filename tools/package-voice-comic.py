"""Build the standalone comic server ZIP from a clean allowlist. Run after npm ci."""
import argparse
import hashlib
import json
import subprocess
from io import BytesIO
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

ROOT = Path(__file__).resolve().parents[1]
TEMPLATE = ROOT / "deploy/voice-comic"


def bundle_server():
    # Refuse runtime imports that would require a node_modules directory on the NAS.
    script = """
        import { build } from "esbuild";
        const result = await build({
          entryPoints: ["server/main.ts"], platform: "node", target: "node24",
          format: "esm", bundle: true, charset: "utf8", metafile: true, write: false
        });
        for (const file of Object.keys(result.metafile.inputs)) {
          if (!/^(server|src\\/shared)\\/.*\\.ts$/.test(file)) throw Error("Unexpected source " + file);
        }
        const [output] = Object.values(result.metafile.outputs);
        if (result.outputFiles.length !== 1 || output.imports.some(i => !i.path.startsWith("node:")))
          throw Error("Expected a single self-contained Node.js module");
        process.stdout.write(result.outputFiles[0].contents);
    """
    return subprocess.check_output(["node", "--input-type=module", "-e", script], cwd=ROOT)


def package():
    compose = (TEMPLATE / "compose.yaml").read_text(encoding="utf-8")
    source_build = "    build:\n      context: ../..\n      dockerfile: server/Dockerfile"
    if compose.count(source_build) != 1:
        raise ValueError("请核对音声漫画服务的 Compose 构建路径。")
    contents = {
        "README.md": (TEMPLATE / "README.md").read_bytes(),
        "LICENSE": (ROOT / "LICENSE").read_bytes(),
        "Dockerfile": (TEMPLATE / "Dockerfile.runtime").read_bytes(),
        ".dockerignore": b"**\n!server.mjs\n",
        "compose.yaml": compose.replace(source_build, "    build: .").encode(),
        "config.example": (TEMPLATE / ".env.example").read_bytes(),
        "server.mjs": bundle_server(),
        "start-local.mjs": (TEMPLATE / "start-local.mjs").read_bytes(),
    }
    data = BytesIO()
    with ZipFile(data, "w") as archive:
        for name, payload in sorted(contents.items()):
            entry = ZipInfo("voice-comic/" + name)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, payload, compress_type=ZIP_DEFLATED)
    return data.getvalue()


if __name__ == "__main__":
    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=ROOT / f"release/nas/Kuma-Voice-Comic-{version}.zip")
    output = parser.parse_args().output
    blob = package()
    output.parent.mkdir(mode=0o700, exist_ok=True, parents=True)
    with output.open("xb") as target:
        target.write(blob)
    print(hashlib.sha256(blob).hexdigest(), output.name)
