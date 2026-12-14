# -*- coding: utf-8 -*-
"""缺陷清单归因分析：把 render_gate --dump 出的逐条缺陷，按「缺陷种类 × 分子族」拆开。

用法:
    python _analyze_bad.py _bad_d_full.json
    python _analyze_bad.py _bad_d_full.json --csv _bad_d_full.csv

为什么要这个脚本：
    闸门只会告诉你「610,236 条里有 N 条不合格」。要决定「修渲染器」还是「剔除分子族」，
    必须知道这些缺陷集中在哪个结构家族上。逐个分子看 SMILES 看不出来，必须量化。

分子族特征（全部由 SMILES 直接算，不依赖构建脚本的中间表）：
    nf         氟原子数
    o_disub    N-芳基**两个邻位都被取代**（2,6-二取代，位阻最大的那类）
    o_alkyl    其中邻位取代基是烷基（甲基/乙基…）
    c4_五元      C4 侧芳环是 5 元芳杂环（三唑/噁二唑/噻二唑/噻吩…）
    c4_六元      C4 侧芳环是 6 元环
    ald_rings   C4 侧取代基的总芳环数
    coum_sub   香豆素苯环是否带取代基

RDKit 环境：本机默认 python（与构建脚本同一套）。
"""
import sys, json, re, argparse, collections, csv

from rdkit import Chem
from rdkit import RDLogger
RDLogger.DisableLog('rdApp.*')

# ---------- 缺陷文案解析 ----------
# render_gate.js::failReasons 产出的文案
KINDS = [
    ('交叉',      re.compile(r'^交叉(\d+)$')),
    ('短键',      re.compile(r'^短键([\d.]+)$')),
    ('长键',      re.compile(r'^长键([\d.]+)$')),
    ('原子过近',  re.compile(r'^原子过近([\d.]+)$')),
    ('标签压线',  re.compile(r'^标签压线([\d.]+)$')),
    ('缩写标签压字', re.compile(r'^缩写标签压字(-?[\d.]+)$')),
    ('环角',      re.compile(r'^环角([\d.]+)°$')),
    ('渲染失败',  re.compile(r'^渲染失败$')),
    ('SVG无键路径', re.compile(r'^SVG无键路径$')),
]


def parse_why(why):
    """['标签压线0.41','长键2.87'] -> [('标签压线',0.41),('长键',2.87)]"""
    out = []
    for w in why or []:
        w = str(w).strip()
        for name, rx in KINDS:
            m = rx.match(w)
            if m:
                val = float(m.group(1)) if m.groups() else None
                out.append((name, val))
                break
        else:
            out.append(('未识别:' + w, None))
    return out


# ---------- 结构特征 ----------
# N-芳基：环内三配位 N 与一个芳碳成**非环**单键（这个芳碳就是 N-芳基的 ipso 碳）
NAR = Chem.MolFromSmarts('[N;X3;R]-!@[c]')
# C4 侧：环内 sp3 的 CH，与芳碳成非环单键（本骨架里唯一符合的就是 C4）
C4AR = Chem.MolFromSmarts('[CH1;R;X4]-!@[c]')


def _heavy_deg(a):
    return sum(1 for x in a.GetNeighbors() if x.GetAtomicNum() > 1)


def _ring_of(mol, idx, ri):
    for r in ri.AtomRings():
        if idx in r:
            return r
    return None


def features(smi):
    """从 SMILES 提取分子族特征；解析失败返回 None"""
    mol = Chem.MolFromSmiles(smi) if smi else None
    if mol is None:
        return None
    ri = mol.GetRingInfo()
    f = {
        'nf': sum(1 for a in mol.GetAtoms() if a.GetSymbol() == 'F'),
        'ncl': sum(1 for a in mol.GetAtoms() if a.GetSymbol() == 'Cl'),
        'nbr': sum(1 for a in mol.GetAtoms() if a.GetSymbol() == 'Br'),
        'o_disub': 0, 'o_alkyl': 0, 'o_ethyl': 0,
        'c4_五元': 0, 'c4_六元': 0, 'c4_芳环数': 0, 'c4_杂原子': '',
        'coum_sub': 0, 'n_atoms': mol.GetNumHeavyAtoms(),
    }
    # --- N-芳基邻位取代 ---
    for (n_, c_) in mol.GetSubstructMatches(NAR):
        ring = _ring_of(mol, c_, ri)
        if not ring or len(ring) < 6:
            continue
        # 邻位 = 环上紧邻 ipso 的两个原子
        ortho = []
        for b in mol.GetAtomWithIdx(c_).GetBonds():
            j = b.GetOtherAtomIdx(c_)
            if j in ring and j != c_:
                ortho.append(j)
        if len(ortho) < 2:
            continue
        subs = [o for o in ortho if _heavy_deg(mol.GetAtomWithIdx(o)) >= 3]
        if len(subs) == 2:
            f['o_disub'] = 1
            for o in subs:
                ext = [x for x in mol.GetAtomWithIdx(o).GetNeighbors()
                       if x.GetIdx() not in ring and x.GetAtomicNum() == 6]
                if ext:
                    f['o_alkyl'] = 1
                    e = ext[0]
                    # 乙基：外部碳自己还挂一个碳
                    if _heavy_deg(e) >= 2:
                        f['o_ethyl'] = 1
    # --- C4 侧取代基 ---
    for (c4, ar) in mol.GetSubstructMatches(C4AR):
        ring = _ring_of(mol, ar, ri)
        if not ring:
            continue
        f['c4_芳环数'] = max(f['c4_芳环数'], 1)
        # 该芳环并了多少个环（稠环）
        n_fused = sum(1 for r in ri.AtomRings() if len(set(r) & set(ring)) >= 2)
        f['c4_芳环数'] = n_fused + 1
        if len(ring) == 5:
            f['c4_五元'] = 1
            het = ''.join(sorted(a.GetSymbol() for a in mol.GetAtoms()
                                 if a.GetIdx() in ring and a.GetSymbol() not in ('C', 'H')))
            f['c4_杂原子'] = het
        elif len(ring) == 6:
            f['c4_六元'] = 1
        break
    return f


def fam_key(f):
    """把特征压成一个人看得懂的族名"""
    if f is None:
        return 'SMILES 解析失败'
    bits = []
    if f['c4_五元']:
        bits.append('C4五元(%s)' % (f['c4_杂原子'] or 'C'))
    elif f['c4_六元']:
        bits.append('C4六元%s' % ('稠环%d' % f['c4_芳环数'] if f['c4_芳环数'] > 1 else ''))
    if f['nf']:
        bits.append('%dF' % f['nf'])
    if f['o_ethyl']:
        bits.append('N-芳基2,6-二乙基')
    elif f['o_disub']:
        bits.append('N-芳基2,6-二取代')
    elif f['o_alkyl']:
        bits.append('N-芳基邻位烷基')
    if f['ncl']:
        bits.append('%dCl' % f['ncl'])
    return ' + '.join(bits) if bits else '无特征'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('dumps', nargs='+')
    ap.add_argument('--csv', default='')
    ap.add_argument('--top', type=int, default=25)
    a = ap.parse_args()

    recs, seen = [], set()
    for p in a.dumps:
        try:
            d = json.load(open(p, encoding='utf-8'))
        except Exception as e:
            print('  跳过 %s（%s）' % (p, e))
            continue
        print('  %-28s %6d 条' % (p.split('\\')[-1].split('/')[-1], len(d)))
        for x in d:
            k = (x.get('code'), x.get('sh'))
            if k in seen:
                continue
            seen.add(k)
            recs.append(x)

    if not recs:
        print('\n没有缺陷记录。')
        return

    n_sh = len(set(r.get('sh') for r in recs))
    print('\n===== 合计 %d 条缺陷，覆盖 %d 片 =====' % (len(recs), n_sh))

    # 1) 按缺陷种类
    kcnt = collections.Counter()
    kworst = {}
    ksole = collections.Counter()      # 该缺陷是否为唯一原因
    for r in recs:
        ps = parse_why(r.get('why'))
        for name, val in ps:
            kcnt[name] += 1
            if val is not None:
                if name not in kworst:
                    kworst[name] = (val, 'min' if name in ('短键', '原子过近', '标签压线', '缩写标签压字') else 'max')
                cur, mode = kworst[name]
                kworst[name] = ((min(cur, val) if mode == 'min' else max(cur, val)), mode)
        if len(ps) == 1:
            ksole[ps[0][0]] += 1

    print('\n----- 1. 按缺陷种类（一条分子可同时犯多种） -----')
    print('%-16s %8s %8s  %s' % ('种类', '出现次数', '独占原因', '最差值'))
    for name, c in kcnt.most_common():
        w = kworst.get(name)
        ws = ('%.3f' % w[0]) if w else '-'
        print('%-16s %8d %8d  %s' % (name, c, ksole.get(name, 0), ws))

    # 2) 按分子族
    print('\n----- 2. 结构特征（算多少条有该特征） -----')
    feat = collections.Counter()
    rows_csv = []
    for r in recs:
        f = features(r.get('s')) if r.get('s') else None
        kinds = [k for k, _ in parse_why(r.get('why'))]
        r['_fam'] = fam_key(f)
        r['_kinds'] = kinds
        if f:
            for k in ('o_disub', 'o_alkyl', 'o_ethyl', 'c4_五元', 'c4_六元'):
                if f[k]:
                    feat[k] += 1
            if f['nf']:
                feat['含F'] += 1
            if f['nf'] >= 2:
                feat['≥2F'] += 1
            if f['nf'] >= 4:
                feat['≥4F'] += 1
            if f['ncl']:
                feat['含Cl'] += 1
        else:
            feat['SMILES 解析失败'] += 1
    tot = len(recs)
    for k, c in feat.most_common():
        print('%-22s %8d  (%5.1f%% 的缺陷)' % (k, c, 100.0 * c / tot))

    # 3) 族名排行
    print('\n----- 3. 族名排行（Top %d） -----' % a.top)
    fcnt = collections.Counter(r['_fam'] for r in recs)
    for fam, c in fcnt.most_common(a.top):
        kk = collections.Counter()
        for r in recs:
            if r['_fam'] == fam:
                kk.update(r['_kinds'])
        det = ', '.join('%s×%d' % (k, v) for k, v in kk.most_common(3))
        print('%6d  %-52s  %s' % (c, fam, det))

    # 4) 交叉表：族 × 主打缺陷
    print('\n----- 4. 主打缺陷 × 关键特征（判断两者是否独立） -----')
    for kind in [k for k, _ in kcnt.most_common(4)]:
        sub = [r for r in recs if kind in r['_kinds']]
        if not sub:
            continue
        d5 = sum(1 for r in sub if 'C4五元' in r['_fam'])
        de = sum(1 for r in sub if '2,6-二乙基' in r['_fam'])
        df = sum(1 for r in sub if re.search(r'\b[2-9]F\b', r['_fam']))
        print('%-16s 共%6d  C4五元 %5d(%4.1f%%)  2,6-二乙基 %5d(%4.1f%%)  ≥2F %5d(%4.1f%%)'
              % (kind, len(sub), d5, 100.0 * d5 / len(sub), de, 100.0 * de / len(sub),
                 df, 100.0 * df / len(sub)))

    if a.csv:
        with open(a.csv, 'w', newline='', encoding='utf-8-sig') as fh:
            w = csv.writer(fh)
            w.writerow(['shard', 'code', '族名', '缺陷', 'SMILES'])
            for r in recs:
                w.writerow([r.get('sh'), r.get('code'), r['_fam'],
                            '+'.join(x for x in r.get('why') or []), r.get('s') or ''])
        print('\n明细 CSV -> %s' % a.csv)


if __name__ == '__main__':
    main()
