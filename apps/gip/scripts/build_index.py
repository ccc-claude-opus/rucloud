#!/usr/bin/env python3
"""產生 gip 的套件索引：public/data/lean.json、public/data/cpp.json。

    python3 scripts/build_index.py            # 兩種都做
    python3 scripts/build_index.py lean       # 只做 Lean
    python3 scripts/build_index.py cpp        # 只做 C/C++

需要：gh（已登入，用它的 token 呼叫 GitHub API）、git、網路。
中間結果快取在 .cache/（可整個刪掉），重跑很快。

Lean：Reservoir 的索引（leanprover/reservoir-index，淺層 clone）＋ GitHub 搜尋
      language:Lean 有 lakefile 的專案（Reservoir 常漏收）＋ data/extra.json，
      依星數取前 TOP 個，extra 一定收。
C/C++：GitHub 搜尋 language:C / language:C++ 星數高的專案，只留「函式庫」：
      ConanCenter 有同名 recipe 的（install 走 conan），或 topics 標了 library
      的（install 走 CMake FetchContent），依星數取前 TOP 個，extra 一定收。
"""
import json, os, re, subprocess, sys, time, urllib.request
from datetime import datetime, timezone
from pathlib import Path

TOP = 100
ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / ".cache"
OUT = ROOT / "public" / "data"
EXTRA = json.loads((ROOT / "data" / "extra.json").read_text())
CACHE.mkdir(exist_ok=True)
OUT.mkdir(parents=True, exist_ok=True)


def log(*a):
    print(*a, file=sys.stderr, flush=True)


def cached(key, fn):
    p = CACHE / (re.sub(r"[^\w.-]", "_", key) + ".json")
    if p.exists():
        return json.loads(p.read_text())
    v = fn()
    p.write_text(json.dumps(v))
    return v


def gh(path):
    """gh api，失敗（404 等）回傳 None。"""
    def run():
        for attempt in range(3):
            r = subprocess.run(["gh", "api", path], capture_output=True, text=True)
            if r.returncode == 0:
                return json.loads(r.stdout)
            if "rate limit" in r.stderr.lower():
                log("  rate limit，等 60 秒…")
                time.sleep(60)
                continue
            return None
        return None
    return cached("gh_" + path, run)


def raw(repo, branch, file):
    def run():
        url = f"https://raw.githubusercontent.com/{repo}/{branch}/{file}"
        try:
            with urllib.request.urlopen(url, timeout=30) as r:
                return r.read().decode("utf-8", "replace")
        except Exception:
            return None
    return cached(f"raw_{repo}_{branch}_{file}", run)


def search(q, pages):
    items = []
    for page in range(1, pages + 1):
        d = gh(f"search/repositories?q={q}&sort=stars&order=desc&per_page=100&page={page}")
        if not d or not d.get("items"):
            break
        items += d["items"]
        time.sleep(2)  # search API：每分鐘 30 次
    return items


def repo_info(full):
    return gh(f"repos/{full}")


def base(r):
    """GitHub repo 物件 → 共同欄位。"""
    return {
        "repo": r["full_name"],
        "description": (r.get("description") or "").strip(),
        "stars": r.get("stargazers_count", 0),
        "license": (r.get("license") or {}).get("spdx_id") or "",
        "homepage": r.get("homepage") or "",
        "topics": r.get("topics") or [],
        "branch": r.get("default_branch") or "main",
        "updated": (r.get("pushed_at") or "")[:10],
    }


def vkey(v):
    """版本字串排序用：數字段比數字，其餘比字串。"""
    return [(0, int(x), "") if x.isdigit() else (1, 0, x) for x in re.split(r"[.\-+_]", v)]


def write(eco, pkgs):
    # 名稱衝突時改用 owner-repo
    seen = {}
    for p in pkgs:
        seen.setdefault(p["name"].lower(), []).append(p)
    for same in seen.values():
        if len(same) > 1:
            for p in same[1:]:
                p["name"] = p["repo"].replace("/", "-").lower()
    doc = {"eco": eco, "generated": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
           "count": len(pkgs), "packages": pkgs}
    path = OUT / f"{eco}.json"
    path.write_text(json.dumps(doc, ensure_ascii=False, indent=1) + "\n")
    log(f"寫入 {path.relative_to(ROOT)}：{len(pkgs)} 個套件")


# ---------------------------------------------------------------- Lean

def lake_name(repo, branch):
    """讀 lakefile 取得 lake 套件名稱；沒有 lakefile 回傳 None。"""
    t = raw(repo, branch, "lakefile.toml")
    if t:
        m = re.search(r'^\s*name\s*=\s*"([^"]+)"', t, re.M)
        if m:
            return m.group(1)
    t = raw(repo, branch, "lakefile.lean")
    if t:
        m = re.search(r'^\s*package\s+(?:«([^»]+)»|([\w.\-]+))', t, re.M)
        if m:
            return m.group(1) or m.group(2)
    return None


def build_lean():
    ri = CACHE / "reservoir-index"
    if not ri.exists():
        log("clone leanprover/reservoir-index…")
        subprocess.run(["git", "clone", "-q", "--depth", "1",
                        "https://github.com/leanprover/reservoir-index.git", str(ri)], check=True)
    pkgs = {}  # repo(lower) → record
    for meta in ri.glob("*/*/metadata.json"):
        m = json.loads(meta.read_text())
        src = next((s for s in m.get("sources", []) if s.get("host") == "github"), None)
        if not src:
            continue
        version, toolchain = "", ""
        vf = meta.parent / "versions.json"
        if vf.exists():
            vs = json.loads(vf.read_text()).get("data") or []
            if vs:
                version, toolchain = vs[0].get("version") or "", vs[0].get("toolchain") or ""
        pkgs[src["fullName"].lower()] = {
            "eco": "lean", "name": m["name"], "repo": src["fullName"],
            "description": (m.get("description") or "").strip(), "stars": m.get("stars", 0),
            "license": m.get("license") or "", "homepage": m.get("homepage") or "",
            "topics": m.get("keywords") or [], "branch": src.get("defaultBranch") or "main",
            "updated": (m.get("updatedAt") or "")[:10], "version": version,
            "toolchain": toolchain, "reservoir": True,
            "install": {"lake": m["name"], "scope": m["owner"], "git": src["gitUrl"],
                        "rev": src.get("defaultBranch") or "main"},
        }
    log(f"Reservoir：{len(pkgs)} 個套件")

    def from_github(r, force=False):
        key = r["full_name"].lower()
        if key in pkgs or r["full_name"] == "leanprover/lean4":
            return
        b = base(r)
        name = lake_name(b["repo"], b["branch"])
        if not name:
            if not force:
                return
            name = b["repo"].split("/")[1]
        pkgs[key] = {"eco": "lean", "name": name, **b, "version": "", "toolchain": "",
                     "reservoir": False,
                     "install": {"lake": name, "git": f"https://github.com/{b['repo']}",
                                 "rev": b["branch"]}}

    found = search("language:Lean+stars:%3E%3D10", 5)
    log(f"GitHub 搜尋 language:Lean：{len(found)} 個 repo，檢查 lakefile…")
    for r in sorted(found, key=lambda r: -r["stargazers_count"])[:250]:
        from_github(r)
    extras = []
    for full in EXTRA.get("lean", []):
        r = repo_info(full)
        if not r:
            log(f"  找不到 extra：{full}")
            continue
        from_github(r, force=True)
        extras.append(full.lower())
    ranked = sorted(pkgs.values(), key=lambda p: -p["stars"])
    top = ranked[:TOP]
    have = {p["repo"].lower() for p in top}
    top += [pkgs[k] for k in extras if k not in have]
    write("lean", top)


# ---------------------------------------------------------------- C/C++

ALIAS = {  # GitHub repo → ConanCenter recipe（名稱對不上的知名套件）
    "google/googletest": "gtest", "curl/curl": "libcurl", "nlohmann/json": "nlohmann_json",
    "abseil/abseil-cpp": "abseil", "boostorg/boost": "boost", "catchorg/catch2": "catch2",
    "google/benchmark": "benchmark", "libsdl-org/sdl": "sdl", "madler/zlib": "zlib",
    "facebook/zstd": "zstd", "lz4/lz4": "lz4", "openssl/openssl": "openssl",
    "jbeder/yaml-cpp": "yaml-cpp", "tencent/rapidjson": "rapidjson", "ocornut/imgui": "imgui",
    "microsoft/gsl": "ms-gsl", "google/flatbuffers": "flatbuffers", "fmtlib/fmt": "fmt",
    "pybind/pybind11": "pybind11", "libuv/libuv": "libuv", "glfw/glfw": "glfw",
    "g-truc/glm": "glm", "assimp/assimp": "assimp", "bulletphysics/bullet3": "bullet3",
    "facebook/folly": "folly", "taskflow/taskflow": "taskflow", "jarro2783/cxxopts": "cxxopts",
    "cliutils/cli11": "cli11", "doctest/doctest": "doctest", "gabime/spdlog": "spdlog",
    "protocolbuffers/protobuf": "protobuf", "grpc/grpc": "grpc", "opencv/opencv": "opencv",
    "google/leveldb": "leveldb", "facebook/rocksdb": "rocksdb", "simdjson/simdjson": "simdjson",
    "zeromq/libzmq": "zeromq", "redis/hiredis": "hiredis", "libgit2/libgit2": "libgit2",
    "nothings/stb": "stb", "raysan5/raylib": "raylib", "microsoft/mimalloc": "mimalloc",
    "jemalloc/jemalloc": "jemalloc", "uNetworking/uWebSockets": "uwebsockets",
    "yhirose/cpp-httplib": "cpp-httplib", "chriskohlhoff/asio": "asio", "llvm/llvm-project": "llvm-core",
    "ggerganov/ggml": "ggml", "google/glog": "glog", "gflags/gflags": "gflags",
    "google/re2": "re2", "google/snappy": "snappy", "apache/arrow": "arrow",
    "libevent/libevent": "libevent", "drogonframework/drogon": "drogon", "oatpp/oatpp": "oatpp",
    "nemtrif/utfcpp": "utfcpp", "ericniebler/range-v3": "range-v3",
    "sqlite/sqlite": "sqlite3", "libjpeg-turbo/libjpeg-turbo": "libjpeg-turbo",
    "glennrp/libpng": "libpng", "harfbuzz/harfbuzz": "harfbuzz", "freetype/freetype": "freetype",
    "xiph/flac": "flac", "xiph/ogg": "ogg", "nih-at/libzip": "libzip", "tukaani-project/xz": "xz_utils",
    "libarchive/libarchive": "libarchive", "mity/md4c": "md4c", "cameron314/concurrentqueue": "concurrentqueue",
    "skypjack/entt": "entt", "kokkos/mdspan": "mdspan", "tcbrindle/span": "tcb-span",
    "boost-ext/sml": "sml", "boost-ext/di": "di", "boost-ext/ut": "boost-ext-ut",
}
LIB_TOPICS = {"library", "header-only", "cpp-library", "c-library", "cplusplus-library",
              "header-only-library", "single-header", "single-header-lib"}
# 不是函式庫的（編譯器、建置工具、範例集）
EXCLUDE = {"gcc-mirror/gcc", "ninja-build/ninja", "upx/upx", "nvidia/cuda-samples", "pjreddie/darknet"}
NOT_LIB = {"awesome", "tutorial", "interview", "book", "course", "algorithms", "leetcode", "awesome-list"}


def conan_recipes():
    def run():
        t = gh("repos/conan-io/conan-center-index/git/trees/master")
        sha = next(x["sha"] for x in t["tree"] if x["path"] == "recipes")
        return [x["path"] for x in gh(f"repos/conan-io/conan-center-index/git/trees/{sha}")["tree"]]
    return set(cached("conan_recipes", run))


def conan_latest(recipe):
    t = raw("conan-io/conan-center-index", "master", f"recipes/{recipe}/config.yml")
    if not t:
        return ""
    vs = re.findall(r'^  "?([^":\s]+)"?:\s*$', t, re.M)
    vs = [v for v in vs if v not in ("folder", "versions")] or vs
    return max(vs, key=vkey) if vs else ""


def match_conan(full, recipes):
    if full.lower() in {k.lower() for k in ALIAS}:
        a = next(v for k, v in ALIAS.items() if k.lower() == full.lower())
        return a if a in recipes else None
    owner, repo = full.lower().split("/")
    cands = [repo, repo.replace("_", "-"), repo.replace("-", "_"), repo.removesuffix(".cpp"),
             repo.removesuffix("-cpp"), repo.removesuffix("cpp"), repo.removeprefix("lib"),
             "lib" + repo, f"{owner}_{repo}", f"{owner}-{repo}"]
    return next((c for c in cands if c in recipes), None)


def build_cpp():
    recipes = conan_recipes()
    log(f"ConanCenter：{len(recipes)} 個 recipe")
    found = {}
    for lang in ("C%2B%2B", "C"):
        for r in search(f"language:{lang}+stars:%3E%3D1500", 10):
            found[r["full_name"].lower()] = r
    log(f"GitHub 搜尋 C/C++：{len(found)} 個 repo")
    pkgs = []

    def make(r):
        b = base(r)
        recipe = match_conan(b["repo"], recipes)
        version, tag = "", ""
        if recipe:
            version = conan_latest(recipe)
        else:
            rel = gh(f"repos/{b['repo']}/releases/latest")
            tag = (rel or {}).get("tag_name") or ""
            version = tag.lstrip("v")
        cmake = bool(recipe) or raw(b["repo"], b["branch"], "CMakeLists.txt") is not None
        return {"eco": "cpp", "name": recipe or b["repo"].split("/")[1].lower(), **b,
                "lang": r.get("language") or "", "version": version, "conan": bool(recipe),
                "install": {"conan": f"{recipe}/{version}" if recipe and version else None,
                            "git": f"https://github.com/{b['repo']}",
                            "tag": tag or b["branch"], "cmake": cmake}}

    for r in sorted(found.values(), key=lambda r: -r["stargazers_count"]):
        if len(pkgs) >= TOP:
            break
        topics = set(r.get("topics") or [])
        if topics & NOT_LIB or r.get("archived") or r["full_name"].lower() in EXCLUDE:
            continue
        is_conan = match_conan(r["full_name"], recipes) is not None
        if not is_conan and not (topics & LIB_TOPICS):
            continue
        log(f"  {r['full_name']}  ★{r['stargazers_count']}  {'conan' if is_conan else 'git'}")
        pkgs.append(make(r))
    have = {p["repo"].lower() for p in pkgs}
    for full in EXTRA.get("cpp", []):
        if full.lower() not in have and (r := repo_info(full)):
            pkgs.append(make(r))
    write("cpp", pkgs)


if __name__ == "__main__":
    which = sys.argv[1:] or ["lean", "cpp"]
    if "lean" in which:
        build_lean()
    if "cpp" in which:
        build_cpp()
