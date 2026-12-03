# -*- coding: utf-8 -*-
"""补回英文/中文名丢失的酯基烷基（2026-12-04）

病史：PYRA/IMDA/三唑并/咪唑并系列与苯并噻唑席夫碱系列，
英文名一律写成 `...-5-carboxylate`（缺 methyl/ethyl/...），
中文名部分写成 `...-羧酸酯`（缺烷基），导致英文名与结构非一一（同名异构数千条）。
本脚本从 SMILES 的酯基 C(=O)O-R 反推 R，再补回名字。
"""
import json, os, re, sys, collections
from rdkit import Chem, RDLogger
RDLogger.DisableLog('rdApp.*')

BASE = r'C:/Users/bc/cocrystal/search/data'
PAT = Chem.MolFromSmarts('[CX3](=O)[OX2][#6]')
EST = re.compile(r'^(methyl|ethyl|propyl|propan-2-yl|butyl|tert-butyl|benzyl|phenyl) ')
EN = {'C': 'methyl', 'CC': 'ethyl', 'CCC': 'propyl', 'C(C)C': 'propan-2-yl',
      'CCCC': 'butyl', 'C(C)(C)C': 'tert-butyl', 'Cc1ccccc1': 'benzyl',
      'c1ccccc1': 'phenyl', 'C(C)(C)': 'propan-2-yl',
      'CC1c2ccccc2-c2ccccc21': '(9H-fluoren-9-yl)methyl'}
CN = {'C': '甲', 'CC': '乙', 'CCC': '丙', 'C(C)C': '异丙',
      'CCCC': '丁', 'C(C)(C)C': '叔丁', 'Cc1ccccc1': '苄',
      'c1ccccc1': '苯', 'C(C)(C)': '异丙',
      'CC1c2ccccc2-c2ccccc21': '(9H-芴-9-基)甲基'}
CN_BARE = re.compile(r'(?<!苯)(?<!环)(甲酸|羧酸)酯')
# 中文酯名不写「基」：甲酸甲酯 / 甲酸乙酯 / 甲酸异丙酯 / 甲酸叔丁酯 / 甲酸苄酯
CN_EST = re.compile(r'(?:甲酸|羧酸)(异丙|叔丁|甲|乙|丙|丁|苄|苯)酯')
CN2EN = {'甲': 'methyl', '乙': 'ethyl', '丙': 'propyl', '异丙': 'propan-2-yl',
         '丁': 'butyl', '叔丁': 'tert-butyl', '苄': 'benzyl', '苯': 'phenyl'}


def _rg(m, o, rr):
    seen, st = {rr}, [rr]
    while st:
        a = st.pop()
        for nb in m.GetAtomWithIdx(a).GetNeighbors():
            j = nb.GetIdx()
            if j == o or j in seen:
                continue
            seen.add(j); st.append(j)
    try:
        return Chem.MolFragmentToSmiles(m, atomsToUse=sorted(seen), rootedAtAtom=rr, canonical=True)
    except Exception:
        return None


def ester_r(m):
    """多酯时优先取「R 是已知烷基/芳甲基」的那个（乙酰氧基的 R 是母核芳环，不在表内）"""
    ms = m.GetSubstructMatches(PAT)
    if not ms:
        return None
    cands = []
    for _, _, o, rr in ms:
        f = _rg(m, o, rr)
        if f:
            cands.append(f)
    if not cands:
        return None
    for f in cands:
        if f in EN:
            return f
    return cands[0]


def fix(r):
    e, n = r.get('e', ''), r.get('n', '')
    tail_est = bool(re.search(r'-carboxylate$', e))
    cn_explicit = CN_EST.search(n)
    need_en = tail_est                       # 后缀是 carboxylate，前缀必须有酯基
    need_cn = bool(CN_BARE.search(n)) and not cn_explicit
    if not (need_en or need_cn):
        return n, e, None
    # 多酯分子（环上甲酸酯 + 侧链乙氧羰基等）：中文名若已写明酯基，以中文为准
    if cn_explicit:
        en_r = CN2EN[cn_explicit.group(1)]
    else:
        m = Chem.MolFromSmiles(r.get('s', ''))
        if m is None:
            return n, e, 'nosmi'
        fr = ester_r(m)
        if fr is None:
            return n, e, 'noester'
        if fr not in EN:
            return n, e, 'unknown:' + fr
        en_r = EN[fr]
    if need_en:
        if EST.match(e):
            e = EST.sub(en_r + ' ', e, count=1)
        else:
            e = en_r + ' ' + e
    if need_cn:
        n = CN_BARE.sub(lambda mm: mm.group(1) + CN[fr] + '酯', n)
    return n, e, 'ok'


def main(apply=False):
    man = json.load(open(os.path.join(BASE, 'products.manifest.json'), encoding='utf-8'))
    tot = 0
    stat = collections.Counter()
    bad = []
    for sh in man['shards']:
        p = os.path.join(BASE, sh)
        d = json.load(open(p, encoding='utf-8'))
        dirty = 0
        for r in d:
            n2, e2, st = fix(r)
            if st:
                stat[st.split(':')[0]] += 1
                if st != 'ok' and len(bad) < 6:
                    bad.append((st, r['n'][:70], r['e'][:70]))
            if n2 != r['n'] or e2 != r['e']:
                dirty += 1
                if apply:
                    r['n'], r['e'] = n2, e2
        if dirty:
            tot += dirty
            if apply:
                tmp = p + '.tmp'
                with open(tmp, 'w', encoding='utf-8') as f:
                    json.dump(d, f, ensure_ascii=False, separators=(',', ':'))
                os.replace(tmp, p)
                man['bytes'][man['shards'].index(sh)] = os.path.getsize(p)
    print('改动 %d' % tot, dict(stat))
    for b in bad:
        print('  ', b)
    if apply:
        with open(os.path.join(BASE, 'products.manifest.json'), 'w', encoding='utf-8') as f:
            json.dump(man, f, ensure_ascii=False, separators=(',', ':'))
        print('manifest 已同步')


if __name__ == '__main__':
    main('--apply' in sys.argv)
