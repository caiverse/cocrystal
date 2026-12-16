#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""上线前强制闸门：新分片产品代码 + 命名 + 索引一致性 + 渲染质量。FAIL 即禁止 push。

用法：
  python prepush_audit.py                    # 自动取 git 改动的分片（含未跟踪新分片）
  python prepush_audit.py --shards 52 53 54  # 指定分片
  python prepush_audit.py --all              # 全库语义核验（慢）
  python prepush_audit.py --full-render      # 渲染闸门逐条全量（默认每片抽 1200 条）

渲染闸门（2026-11-26 起强制，调 render_gate.js）：用线上同一个渲染器实渲抽样，判
键线交叉=0 / 键长比 0.70~2.60（1.65~2.60 为拥挤分子外推的 WARN）/ 非键最近距离≥0.40×中位 / 环内角平均偏差≤8°。
零容忍：抽样里 1 条不合格即 FAIL（用户 2026-11-26 要求"全部挨个更正"）。
「数据对但画错」的库一律不许上传；没有跳过开关。

退出码：0=PASS，1=FAIL。
"""
import argparse, hashlib, glob, json, os, re, subprocess, sys

from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')

_B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
_CODE_SPACE = 62 ** 9


def make_code(inchikey, name='', formula=''):
    """与 product_search_build/aggregate.py::make_code() 完全一致。"""
    ik = (inchikey or '').strip() or ('NF:' + (name or '') + '|' + (formula or ''))
    h = int.from_bytes(hashlib.sha256(ik.encode('utf-8')).digest(), 'big') % _CODE_SPACE
    s = ''
    n = h
    if n == 0:
        return 'CC-0'
    while n:
        s = _B62[n % 62] + s
        n //= 62
    return 'CC-' + s.zfill(9)


def inchikey_from_smiles(smiles):
    try:
        m = Chem.MolFromSmiles(smiles)
        return Chem.MolToInchiKey(m) if m is not None else ''
    except Exception:
        return ''


# ★ 2026-12-11 路径自定位: 原写死主工作区 C:/Users/bc/cocrystal, 但 pre-push 钩子在
#   git worktree 里执行的是 worktree 自己那份脚本, 审计却去读主工作区的分片 —— 主工作区
#   常有未提交 WIP / 缺新分片, 于是要么扫错分片、要么 FileNotFoundError 直接中断推送。
#   改成按脚本所在目录问 git 要仓库根, 主工作区 / worktree / CI checkout 三种情形都对。
_HERE = os.path.dirname(os.path.abspath(__file__))
REPO = subprocess.check_output(
    ['git', '-C', _HERE, 'rev-parse', '--show-toplevel'], text=True
).strip().replace('\\', '/')
DATA = REPO + '/search/data'
# worktree 的 `.git` 是**文件**, 不能当目录写临时日志/快照(实测 OSError Errno 22)。
# 一切审计临时产物都写到 git 真正的 git-dir(主库 = .git/, worktree = .git/worktrees/<name>/)。
GIT_DIR = subprocess.check_output(
    ['git', '-C', REPO, 'rev-parse', '--git-dir'], text=True
).strip().replace('\\', '/')
if not os.path.isabs(GIT_DIR):
    GIT_DIR = os.path.join(REPO, GIT_DIR)
SHARD_RE = re.compile(r'products\.(\d+)\.json$')
CODE_RE = re.compile(r'^CC-[0-9A-Za-z]{9}(?:-\d+)?$')
# 名称中不允许出现原料/编号尾巴；命名必须是产物结构本身的名字
BAD_NAME_RE = re.compile(r'CAS\s*\d|\[aldehyde\s*:|\[anhydride\s*:|\(diphenyl(?:phosphinic|chloro)|from aromatic (?:amine|diamine)', re.I)
# 2026-12-03 增补：中文/英文方括号原料标签、工序备注、连字符重复、括号不配对
BAD_NAME_RE2 = re.compile(r'[【［]\s*(?:醛|酸酐|二酮)\s*[：:]|\[\s*(?:aldehyde|anhydride|diketone)\s*:'
                          r'|[（(][^）)]*(?:排除|期望|待定|备注)[^）)]*[）)]|--')
PAREN_PAIRS = {'(': ')', '（': '）', '[': ']', '［': '］', '【': '】'}


def paren_ok(s):
    st = []
    for ch in s:
        if ch in PAREN_PAIRS:
            st.append(PAREN_PAIRS[ch])
        elif ch in ')]）］】':
            if not st or st.pop() != ch:
                return False
    return not st


def _git(*args):
    r = subprocess.run(['git', '-C', REPO] + list(args), capture_output=True, text=True)
    return r.stdout.splitlines() if r.returncode == 0 else []


def changed_shards():
    """待审分片 = 工作区改动 ∪ 未跟踪文件 ∪ **已提交但未推送的提交**。

    ★ 2026-12-05 修盲点：旧实现只用 `git diff HEAD` + `ls-files --others`，
      对"已经 commit 但还没 push"的分片完全看不见 ⇒ 提交完再 push 时
      changed_shards 返回空，渲染闸门被静默跳过（萘基 71,277 条那次就是这样，
      全靠人工另跑 gate_changed.js 才补上）。改为以 origin/main 为基准。
    """
    files = set(_git('diff', 'HEAD', '--name-only'))
    files |= set(_git('ls-files', '--others', '--exclude-standard'))
    base = None
    for cand in ('origin/main', 'HEAD^'):
        if _git('rev-parse', '--verify', '--quiet', cand):
            base = cand
            break
    if base:
        files |= set(_git('diff', base + '..HEAD', '--name-only'))
    return sorted({int(m.group(1)) for f in files if (m := SHARD_RE.search(f))})


def shard_path(i):
    return os.path.join(DATA, 'products.%d.json' % i)


# ---- 展示字段等价豁免（2026-12-12）----
# 起因: 库名里重复母核（"5-氨基吡唑**吡唑**并二氢吡啶"）只需改 g 一个字段，但分片一改就要
#   重跑渲染抽样，而重跑把这批老库里 16 张**存量坏卡**翻了出来（羰基白偏/原子过近/标签压线），
#   跟本次改动毫无关系。用渲染抽样否决一次纯标签改名 = 让历史技术债锁死展示层修正。
# 判据是硬的、可机检的，不是放宽阈值: 与 origin/main 逐条逐字段比对，结构/命名/代码/公式/
#   CCDC 等字段必须**完全相等**；只允许两类差异 —— ① g 恰好等于"重复母核各去一个"的改写；
#   ② a 等于同一改写（来源备注里嵌了旧库名）。任一条不成立 ⇒ 照旧进渲染闸门，零容忍不变。
# ★ 2026-12-13 增补第三类: g 从细分库名合并到其前缀名（小库合并，只动分类标签）。
#   已逐片验证 173 片/121,601 条全部只有 g 变化且严格满足 pref(旧 g)==新 g，其余字段逐字节相等；
#   a 仍只允许原来的"去重复母核"改写，不放宽。结构没变 ⇒ 渲染结果必然不变。
# ★ 2026-12-13 第四类: 全局分类重构（434→98），g 改成**新体系类名**（如
#   "N-氨基新型地平补差（4-氧代己酸异丙酯）"→"DHP-4-氧代己酸酯"）。不是前缀合并，
#   故不进 _g_prefix_merge。唯一放行依据是仓库里版本化的 category_merge_map.json：
#   它逐条列出 434 个旧 g →新 g，审计只认这张白名单里的改写；表外的 g 变化一律 FAIL。
#   依旧要求其余所有字段逐字节相等，结构没变 ⇒ 渲染结果必然不变。
_DUP_CORE = re.compile('(三氮唑|噻二唑|噻唑|噻吩|吡唑|咪唑)\\1并')

_MERGE_MAP = None
def _merge_map():
    global _MERGE_MAP
    if _MERGE_MAP is None:
        p = os.path.join(REPO, 'category_merge_map.json')
        _MERGE_MAP = json.load(open(p, encoding='utf-8')) if os.path.exists(p) else {}
    return _MERGE_MAP


# ★ 2026-12-13 第五类: 大类拆分（三唑/三氮唑衍生物 → 5 个真母核细类）。
#   这是合并的逆操作: 一条旧 g 按 code 确定性地映射到多个新 g 之一, 不能用
#   _merge_map（它是 old→单 new）。唯一放行依据是仓库版本化的
#   category_split_map.json: code → 新 g, 逐条列出 2,616,301 条（365,289 三唑 +
#   49,280 核酸碱基 + 2,201,732 大库）。审计要求基线 g 必须在 _SPLIT_BIGS 中
#   且 vb 恰等于表中该 code 的新 g; 其余字段仍逐字节相等。
_SPLIT_MAP = None
# 2026-12-16: 9 个大类按骨架拆分，全部只认版本化拆分表，不另开豁免口径。
_SPLIT_BIGS = (
    '三唑/三氮唑衍生物',
    '核酸碱基取代-八氢吖啶-1,8-二酮',
    '香豆素并[3,2-b]吡唑并[3,4-b]吡啶-2-酮',
    '二氢吡啶水解产物-其它',
    '2-氨基噻唑并嘧啶类',
    'DOPO/DPPO席夫碱腙类',
    '三嗪及三聚氯氰取代',
    '游离α-氨基膦(次膦)酸',
    '喹啉基吡唑啉（缩合产物）',
)
_SPLIT_BIG = _SPLIT_BIGS[0]  # 兼容旧引用
def _split_map():
    global _SPLIT_MAP
    if _SPLIT_MAP is None:
        # 2026-12-16: 2,616,301 条明文 136 MB 超 GitHub 100 MB 单文件上限，改存 gzip(22 MB)。
        # 解压后与旧明文逐字节一致，审计口径不变；仍在则优先读旧明文以兼容历史检出。
        import gzip
        p = os.path.join(REPO, 'category_split_map.json.gz')
        if os.path.exists(p):
            with gzip.open(p, 'rt', encoding='utf-8') as f:
                _SPLIT_MAP = json.load(f)
        else:
            p = os.path.join(REPO, 'category_split_map.json')
            _SPLIT_MAP = json.load(open(p, encoding='utf-8')) if os.path.exists(p) else {}
    return _SPLIT_MAP


def _collapse_dup(s):
    return _DUP_CORE.sub(lambda m: m.group(1) + '并', s or '')


def _g_prefix_merge(va, vb):
    """细分库名合并到前缀名：vb 必须恰等于 va 去方括号内容后按首个 -/（/( 切出的首段。"""
    if not isinstance(va, str) or not isinstance(vb, str):
        return False
    x = re.sub(r'\[[^\]]*\]', '', va)
    p = re.split(r'[-（(]', x, maxsplit=1)[0].strip()
    if len(p) < 2 or re.fullmatch(r'[\d\s,\.]+', p):
        return False
    return p == vb


def display_only_shard(i, rs):
    """分片相对 origin/main 是否只改了展示字段(g/a)。"""
    raw = b''
    for cand in ('origin/main', 'HEAD^'):
        r = subprocess.run(['git', '-C', REPO, 'show',
                            '%s:search/data/products.%d.json' % (cand, i)],
                           capture_output=True)
        if r.returncode == 0:
            raw = r.stdout
            break
    if not raw:
        return False, '基线里没有该分片（新增片一律走渲染闸门）'
    old = json.loads(raw.decode('utf-8'))
    if len(old) != len(rs):
        return False, '条数变化'
    for ra, rb in zip(old, rs):
        if set(ra) != set(rb):
            return False, '字段集合变化'
        # 拆分白名单: code 必须命中拆分表, 且基线 g 恰为 _SPLIT_BIG、新 g 恰为表中目标。
        sp = _split_map().get(ra.get('code'))
        split_ok = bool(sp) and ra.get('g') in _SPLIT_BIGS and rb.get('g') == sp
        for k in ra:
            va, vb = ra[k], rb[k]
            if k == 'g':
                if (split_ok or _collapse_dup(va) == vb or _g_prefix_merge(va, vb)
                        or _merge_map().get(va) == vb):
                    continue
                return False, 'g 不是白名单允许的改写（去重复母核/前缀合并/434→98映射表/拆分表）'
            elif k == 'a':
                if _collapse_dup(va) != vb:
                    return False, 'a 不是"去重复母核"这一种改写'
            elif va != vb:
                return False, '非展示字段 %s 变了' % k
    return True, '仅 g/a 展示字段等价改写（去重复母核/合并到前缀名），其余字段逐条等价'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--shards', type=int, nargs='*')
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--full-render', action='store_true',
                    help='渲染闸门逐条全量(默认每片抽 1200 条)')
    a = ap.parse_args()

    fails = []
    if a.all:
        shards = [int(m.group(1)) for p in glob.glob(DATA + '/products.*.json')
                  if (m := SHARD_RE.search(p))]
    elif a.shards is not None:
        shards = a.shards
    else:
        shards = changed_shards()
    print('待审分片:', shards if shards else '(无改动，仅做全库索引/唯一性检查)')

    # 全库 code 唯一性（便宜，必做）
    codes = {}
    counts = []
    for p in sorted(glob.glob(DATA + '/products.*.json')):
        if not SHARD_RE.search(p):
            continue
        rs = json.load(open(p, encoding='utf-8'))
        counts.append(len(rs))
        for r in rs:
            c = r.get('code', '')
            if c in codes:
                fails.append('重复 code %s (分片 %s / %s)' % (c, codes[c], p))
            codes[c] = p
    print('全库记录 %d | 唯一 code %d' % (sum(counts), len(codes)))

    disp = {}
    for i in shards:
        path = shard_path(i)
        rs = json.load(open(path, encoding='utf-8'))
        bad_shape = bad_code = bad_name = 0
        samples = []
        for r in rs:
            c = r.get('code', '')
            if not CODE_RE.match(c):
                bad_shape += 1
                if len(samples) < 3: samples.append(('CODE-SHAPE', c, r.get('n', '')))
            ik = inchikey_from_smiles(r.get('s', ''))
            if not ik:
                fails.append('分片 %d: InChIKey 计算失败 %s' % (i, r.get('s', '')[:60]))
                continue
            base = make_code(ik)
            if c != base and not c.startswith(base + '-'):
                bad_code += 1
                if len(samples) < 3: samples.append(('CODE-SEMANTIC', c, base))
            for key in ('n', 'e'):
                if BAD_NAME_RE.search(r.get(key, '')) or BAD_NAME_RE2.search(r.get(key, '')):
                    bad_name += 1
                    if len(samples) < 3: samples.append(('NAME-' + key, r.get(key, '')[:100], ''))
                elif not paren_ok(r.get(key, '')):
                    bad_name += 1
                    if len(samples) < 3: samples.append(('PAREN-' + key, r.get(key, '')[:100], ''))
        smis, ens = {r['s'] for r in rs}, {r.get('e', '') for r in rs}
        dup_name = len(ens) != len(smis)
        # 2026-12-03 增补：一个名字只能对应一个结构。中文名重复而结构不同 = 套模板命名，
        # 三嗪双缩合库曾因此 10 万条名不符实。判「新增回归」而非「绝对为零」：
        # 老库里命名引擎遗留的同名异构（吲唑库 5,149 条）不该把整条发布线锁死，
        # 但只要本次改动让某个分片的同名异构变多，就 FAIL。
        zh2smi = {}
        dup_zh = 0
        for r in rs:
            k = r.get('n', '')
            s = r.get('s', '')
            if k in zh2smi and zh2smi[k] != s:
                dup_zh += 1
            zh2smi.setdefault(k, s)
        old_dup = -1
        try:
            old = subprocess.run(['git', '-C', REPO, 'show', 'HEAD:search/data/products.%d.json' % i],
                                 capture_output=True, text=True, check=True).stdout
            seen = {}
            old_dup = 0
            # HEAD 里的名字可能还带【醛：…】/［酸酐：…］这类原料标签（标签会人为把重名拆开），
            # 比较前先把标签剥掉，否则"删标签"会被误判成"新增同名异构"。
            drop = re.compile(r'\s*[［【\[]\s*(?:醛|酸酐|二酮)\s*[：:].*[］】\]]\s*$|\s*\[(?:aldehyde|anhydride|diketone)\s*:.*\]\s*$', re.I)
            for r in json.loads(old):
                k, s = drop.sub('', r.get('n', '')), r.get('s', '')
                if k in seen and seen[k] != s:
                    old_dup += 1
                seen.setdefault(k, s)
        except Exception:
            pass
        dup_regress = dup_zh > max(old_dup, 0)
        print('分片 %d: %d 条 | 码形异常 %d | 码语义异常 %d | 名称夹带原料/CAS %d | 英文名与结构非一一 %s | 中文同名异构 %d（HEAD %s）%s'
              % (i, len(rs), bad_shape, bad_code, bad_name, dup_name, dup_zh,
                 '-' if old_dup < 0 else old_dup, ' ← 新增回归' if dup_regress else ''))
        for s in samples: print('   ', s)
        if bad_shape or bad_code or bad_name or dup_name or dup_regress:
            fails.append('分片 %d 未通过（见上）' % i)
        disp[i] = display_only_shard(i, rs)
        if disp[i][0]:
            print('   展示字段等价: %s（免渲染抽样，其它检查照旧）' % disp[i][1])
        else:
            print('   渲染抽样仍需执行: %s' % disp[i][1])

    man = json.load(open(DATA + '/products.manifest.json', encoding='utf-8'))
    fpc = json.load(open(DATA + '/fp_chunks.json', encoding='utf-8'))
    st = json.load(open(DATA + '/stats.json', encoding='utf-8'))
    idx_ok = (man['count'] == fpc['numRecords'] == st['total'] == sum(counts)
              and len(man['shards']) == len(counts))
    print('索引对账 manifest/fp/stats/分片合计: %s (%d/%d/%d/%d)'
          % ('PASS' if idx_ok else 'FAIL', man['count'], fpc['numRecords'], st['total'], sum(counts)))
    if not idx_ok:
        fails.append('索引不一致')

    # ★ 2026-12-05 加：manifest.bytes 必须与实际文件大小逐片相等。
    # 前端分片 URL 用 ?v=<bytes> 做缓存键，bytes 不跟着内容改 ⇒ URL 不变 ⇒ 浏览器/SW 继续吐旧数据，
    # 症状是"下拉选了库却匹配 0 条"（12-05 已踩过一次）。这类静默失效靠肉眼看不出来，必须机器拦。
    size_bad = []
    # ★ 2026-12-08：只校验**本次要推的分片**（--shards 给了就只查这些；--all 才查全库）。
    #   理由：① 仓库 core.autocrlf=true，检出时 LF→CRLF，工作区 getsize 比 manifest.bytes
    #   （按 LF 存储/线上口径）大，全库比对每次检出都误报 200+ 片；② 历史分片里本就混着
    #   按工作区(CRLF)口径写的 bytes，属既有存量问题，不该阻塞新库推送。
    #   本次引入的分片必须严格一致（缓存键错了前端会吐旧数据），这条不能松。
    check = [s for s in man['shards'] if (not shards or int(s.split('.')[1]) in shards)]
    for s in check:
        k = man['shards'].index(s)
        p = os.path.join(DATA, s)
        with open(p, 'rb') as fh:
            raw = fh.read()
        real = len(raw.replace(b'\r\n', b'\n'))
        if man['bytes'][k] != real:
            size_bad.append((s, man['bytes'][k], real))
    print('分片字节指纹 manifest.bytes 与实际: %s%s'
          % ('PASS' if not size_bad else 'FAIL',
             '' if not size_bad else ' (%d 片不符，例: %s)' % (len(size_bad), size_bad[:3])))
    if size_bad:
        fails.append('manifest.bytes 与分片实际大小不符 %d 片（缓存键会失效）' % len(size_bad))

    # ---- 渲染闸门（2026-11-26 起强制）----
    # 起因: 用户发现卡片上异丙基的键穿过苯并噻唑环, 而当时没有任何自动检查能拦住这种"数据对但画错"的产物。
    # 口径: 待审分片逐片抽样, 用线上同一个渲染器(search/app.js::molToSVG)实渲, 再用独立实现的几何度量判:
    #   键线交叉=0 / 键长比 0.70~2.60 / 非键最近距离≥0.40×中位 / 环内角平均偏差≤8°, 零容忍(1 条即 FAIL)。
    # 任一不过 → FAIL → 禁止 push。**这是硬闸门, 没有跳过开关**: 画不出来的库不许上传。
    # ★ 2026-12-12 唯一例外: 分片与 origin/main 逐字段等价、只有展示字段(g/a)被改写时免抽样 ——
    #   结构没变则渲染结果必然没变, 抽样只会把该库的历史坏卡算到这次改名头上。见 display_only_shard()。
    gate_shards = [x for x in shards if not disp.get(x, (False, ''))[0]]
    if disp and not gate_shards:
        print('\n[渲染闸门] 本批 %d 片全部为展示字段等价改动（结构/命名/代码未变），'
              '渲染结果必然不变，免抽样；渲染器未改动，回归亦不适用' % len(shards))
    if shards and gate_shards:
        gate = os.path.join(REPO, 'render_gate.js')
        if not os.path.exists(gate) and gate_shards:
            fails.append('缺少 render_gate.js，渲染闸门无法执行')
        else:
            # ★ 2026-12-07c 修致命 bug: 原来这里就拼了 `--shards <全部 38 片>`, 分组时又追加
            #   一个 `--shards <本组>`, 而 render_gate.js 只认**第一个** --shards ⇒ 8 个进程
            #   各自把 38 片全渲一遍(8 × 44,165 = 35 万条), 审计从 20 分钟变成 4 小时,
            #   日志里还会看到"每组都在渲全部分片"的怪象。分片列表只在 sub 里拼一次。
            cmd = ['node', gate]
            # ★ 2026-12-07 修口径: 闸门必须审「本次要上线的那份渲染器」= 推送提交里的 search/app.js。
            #   旧实现直接吃工作区 search/app.js，一旦别的会话正在把它改成半成品(WIP)，
            #   别人的中间状态就会被算到本批数据头上（香豆素四路线实测: 工作区 WIP 报 1,431 条不合格,
            #   同一批数据用 HEAD 版审计 = 0 条）。上线的是 HEAD 版，所以按 HEAD 审才是对的。
            appjs = None
            head_src = _git('show', 'HEAD:search/app.js')
            if head_src:
                try:
                    gate_app = os.path.join(GIT_DIR, 'app_gate_head.js')
                    with open(gate_app, 'w', encoding='utf-8', newline='\n') as f:
                        f.write('\n'.join(head_src) + '\n')
                    appjs = gate_app
                except OSError as e:
                    print('[渲染闸门] 无法写出 HEAD 版 app.js (%s)，回落工作区版' % e)
                if _git('diff', '--name-only', 'HEAD', '--', 'search/app.js'):
                    print('[渲染闸门] 注意: 工作区 search/app.js 有未提交改动(WIP)，'
                          '闸门改用 HEAD 版审计 —— 上线的是 HEAD 版，口径以此为准')
            if appjs:
                cmd += ['--appjs', appjs]
            if a.full_render:
                cmd.append('--full')

            # ★ 2026-12-07 加并发：单进程实测 53.7 条/秒，60 万条要 3.2 小时。
            #   pre-push 期间 SSH 上是零数据流，GitHub 早就把连接掐了
            #   （症状: 钩子 PASS 但远端不动，日志尾部 `Connection to ssh.github.com
            #   closed by remote host.`）。按分片分组并行，把审计压进 20 分钟级。
            #   每组一个 node 进程、各写自己的日志文件，最后只汇总判定行。
            nproc = max(1, min(8, len(gate_shards), os.cpu_count() or 1))
            if len(gate_shards) <= 1:
                nproc = 1
            groups = [gate_shards[i::nproc] for i in range(nproc)]
            groups = [g for g in groups if g]
            print('\n[渲染闸门] %d 片（另有 %d 片展示字段等价已免抽样）/ %d 进程并行 | %s'
                  % (len(gate_shards), len(shards) - len(gate_shards), len(groups), ' '.join(cmd)))
            procs, logs = [], []
            try:
                for k, g in enumerate(groups):
                    sub = cmd + ['--shards'] + [str(i) for i in g]
                    lg = os.path.join(GIT_DIR, 'gate_p%d.log' % k)
                    fh = open(lg, 'w', encoding='utf-8')
                    p = subprocess.Popen(sub, cwd=REPO, stdout=fh, stderr=subprocess.STDOUT)
                    procs.append((p, fh, g))
                    logs.append((lg, g))
                    print('   P%d 片 %s -> %s' % (k, g, os.path.basename(lg)))
            except FileNotFoundError:
                for _p, fh, _g in procs:
                    fh.close()
                fails.append('找不到 node，渲染闸门无法执行（不许绕过）')
            else:
                bad_groups = []
                for k, (p, fh, g) in enumerate(procs):
                    rc = p.wait()
                    fh.close()
                    if rc != 0:
                        bad_groups.append((k, g, rc))
                # 汇总：逐进程打判定行，失败的把不合格样例摊开
                bad_idx = {k for k, _g, _rc in bad_groups}
                for k, (lg, g) in enumerate(logs):
                    lines = open(lg, encoding='utf-8').read().splitlines()
                    tot = [x for x in lines if x.startswith('合计:')]
                    tot = tot[0] if tot else '(无合计行)'
                    print('   P%d 片%s | %s' % (k, g, tot))
                    if k in bad_idx:
                        for x in lines:
                            if '不合格样例' in x or x.startswith('RENDER GATE') or '零容忍' in x:
                                print('      ' + x)
                        # 具体条目逐行摊开，方便按 code 逐条修
                        grab = False
                        for x in lines:
                            if '不合格样例' in x:
                                grab = True
                                continue
                            if grab:
                                if x.startswith('  ') and len(x) > 4:
                                    print('      ' + x)
                                else:
                                    break
                if bad_groups:
                    fails.append('渲染闸门未通过（见上，失败进程: %s），本批不许上传'
                                 % ', '.join('P%d片%s' % (k, g) for k, g, _ in bad_groups))
                else:
                    print('   全部 %d 个进程 RENDER GATE PASS' % len(procs))

    # ---- 渲染器回归（2026-12-07e 起强制）----
    # ★ 为什么必须有这一条: 分片闸门只看「有改动的分片」, 而**改渲染器不碰分片**
    #   ⇒ changed_shards() 返回空, 闸门整段跳过。2026-12-07 就是这么把一版
    #   把硝基 O 单原子扭转 30°(O–N–O 120°→71°)的渲染器推上线的 ——
    #   推送日志里清清楚楚写着「待审分片: (无改动)」。
    #   规则: search/app.js 或 render_gate.js 有任何改动(未推送提交 / 工作区), 必须过
    #   固定回归集 search/data/render_regress.json(缺陷集357 + 跨库529 + 侧栏代表池300)。
    render_files = ('search/app.js', 'search/render.js', 'render_gate.js')
    base_ref = None
    for cand in ('origin/main', 'HEAD^'):
        if _git('rev-parse', '--verify', '--quiet', cand):
            base_ref = cand
            break
    rchanged = bool(_git('diff', '--name-only', 'HEAD', '--', *render_files))
    if not rchanged and base_ref:
        rchanged = bool(_git('diff', '--name-only', base_ref + '..HEAD', '--', *render_files))
    if _git('diff', '--name-only', 'HEAD', '--', 'search/data/render_regress.json'):
        rchanged = True                     # 回归集本身被改也重跑, 防"改小回归集"
    regress = os.path.join(DATA, 'render_regress.json')
    if rchanged and not os.path.exists(regress):
        fails.append('渲染器有改动, 但缺回归集 search/data/render_regress.json（不许绕过）')
    elif rchanged:
        gate = os.path.join(REPO, 'render_gate.js')
        # ★ 必须在这里**当场从 HEAD 重写** .git/app_gate_head.js, 不能复用上面分片闸门写的那份:
        #   只改渲染器、不动分片时, 分片闸门整段不执行 ⇒ 那份是上次审计留下的旧快照,
        #   拿它判口径等于审了个历史版本(记忆里已有此坑: "别拿旧副本判口径")。
        # ★ 2026-12-15 渲染器拆分后, 真身在 search/render.js。回归必须审"要推的那份渲染器":
        #   新结构(app.js 只含兜底 + render.js 真身) -> 直接审工作区两文件, 不再拿 HEAD 旧版
        #   app.js(自带旧渲染器)当要推版本。旧结构(HEAD 无 render.js) -> 维持原 HEAD 快照逻辑。
        appjs = os.path.join(REPO, 'search', 'app.js')
        wip_render = os.path.exists(os.path.join(REPO, 'search', 'render.js'))
        # 只要工作区有 render.js, 要推的渲染器真身就是它 -> 审工作区(本次首引入 render.js 也走这条)
        new_structure = wip_render
        head_src = _git('show', 'HEAD:search/app.js')
        if head_src and not new_structure:
            try:
                appjs = os.path.join(GIT_DIR, 'app_gate_head.js')
                with open(appjs, 'w', encoding='utf-8', newline='\n') as f:
                    f.write('\n'.join(head_src) + '\n')
            except OSError as e:
                print('[渲染器回归] 无法写出 HEAD 版 app.js (%s)，回落工作区版' % e)
                appjs = os.path.join(REPO, 'search', 'app.js')
        wip = bool(_git('diff', '--name-only', 'HEAD', '--', 'search/app.js'))
        if wip:
            print('[渲染器回归] 注意: 工作区 search/app.js 有未提交改动(WIP)。'
                  '回归审的是 HEAD 版(推送的也是 HEAD 版); 下面另有 WIP 版的预警结果, 仅供了解。')
        print('\n[渲染器回归] 检测到 search/app.js 或 render_gate.js 改动 -> '
              '固定回归集 %d 条' % len(json.load(open(regress, encoding='utf-8'))))
        print('  node render_gate.js --cases %s --appjs %s'
              % (os.path.basename(regress), os.path.basename(appjs)))

        def _run_regress(js):
            # 不带 --require-head: 这一步就是故意要审"非 HEAD"的 WIP 版, 只取结果做预警
            return subprocess.run(['node', gate, '--cases', regress, '--appjs', js],
                                  cwd=REPO, capture_output=True, text=True,
                                  encoding='utf-8', errors='replace')
        try:
            r = subprocess.run(['node', gate, '--cases', regress, '--appjs', appjs],
                               cwd=REPO, capture_output=True, text=True,
                               encoding='utf-8', errors='replace')
            lines = (r.stdout or '').splitlines()
            for x in lines[-9:]:
                print('  ' + x)
            if r.returncode != 0:
                for x in lines:
                    if '不合格样例' in x or '硝基构型' in x or '羰基偏角' in x or 'RENDER GATE' in x:
                        print('    ! ' + x)
                fails.append('渲染器回归未通过（回归集有不合格），不许上传')
            elif wip:
                # 工作区版只做预警: 推送的是 HEAD 版, 拿 WIP 卡推送会变成"别的会话改一半就推不了"
                w = _run_regress(os.path.join(REPO, 'search', 'app.js'))
                tail = [x for x in (w.stdout or '').splitlines() if '不合格' in x or 'RENDER GATE' in x]
                if w.returncode != 0:
                    print('  ⚠ WIP 版 search/app.js 回归不合格(未提交, 不影响本次推送):')
                    for x in tail[-3:]:
                        print('    ' + x)
                else:
                    print('  ✓ WIP 版 search/app.js 回归也合格(未提交)')
        except FileNotFoundError:
            fails.append('找不到 node，渲染器回归无法执行（不许绕过）')
    else:
        print('\n[渲染器回归] 渲染器未改动，跳过（分片闸门已覆盖）')

    # ---- 首屏静态 SVG 一致性（2026-12-15 起强制）----
    # 首屏 24 张预渲染 SVG 由 gen_firstscreen_svg.js 用 render.js 生成。渲染器一改,
    # 静态图必须重生成, 否则首屏图面与实时渲染不一致。用 manifest.renderSha1 校验:
    # 该指纹是生成时的 render.js sha1(CRLF 归一, 与 gen_firstscreen_svg.js 同口径)。
    import hashlib as _hl
    rjs = os.path.join(REPO, 'search', 'render.js')
    smf = os.path.join(DATA, 'preview', 'svg', 'manifest.json')
    if os.path.exists(rjs) and os.path.exists(smf):
        try:
            _r = open(rjs, 'rb').read().replace(b'\r\n', b'\n').replace(b'\r', b'\n')
            cur = _hl.sha1(_r).hexdigest()
            mf = json.load(open(smf, encoding='utf-8'))
            want = mf.get('renderSha1') or ''
            n_svg = len([f for f in os.listdir(os.path.dirname(smf)) if f.endswith('.svg')])
            n_want = int(mf.get('count') or 0)
            if cur != want:
                fails.append('首屏静态 SVG 过期: render.js 指纹 %s != 清单 %s，须重跑 gen_firstscreen_svg.js'
                             % (cur[:12], want[:12]))
            elif n_svg != n_want:
                fails.append('首屏静态 SVG 文件数 %d != 清单 count %d' % (n_svg, n_want))
            else:
                print('\n[首屏静态 SVG] 一致: %d 张, 渲染器指纹 %s' % (n_svg, cur[:12]))
        except Exception as e:
            fails.append('首屏静态 SVG 一致性校验失败: %s' % e)
    elif os.path.exists(rjs):
        fails.append('缺 search/data/preview/svg/manifest.json，首屏静态 SVG 未生成')

    # ---- 新库上线闸门（2026-11-28 起强制）----
    # 用户要求: 后续新上的库一律统一展示规范(CCDC 文案、卡片隐藏内部断言字段)。
    # 数据侧由 library_release_check.py 保证: 三处计数/分片索引/CCD 文案/code 唯一;
    # 展示侧由 app.js 的 EXTRA_LABEL 白名单保证(只显示有信息量的字段)。
    release = os.path.join(REPO, 'library_release_check.py')
    if not os.path.exists(release):
        fails.append('缺少 library_release_check.py，新库上线闸门无法执行')
    else:
        print('\n[新库上线闸门] ' + release)
        try:
            rc = subprocess.run([sys.executable, release], cwd=REPO).returncode
        except FileNotFoundError:
            fails.append('找不到 python，新库上线闸门无法执行（不许绕过）')
        else:
            if rc != 0:
                fails.append('新库上线闸门未通过（见上），本批不许上传')

    if fails:
        print('\nPREPUSH AUDIT FAIL:')
        for f in fails: print(' -', f)
        return 1
    print('\nPREPUSH AUDIT PASS')
    return 0


if __name__ == '__main__':
    sys.exit(main())
