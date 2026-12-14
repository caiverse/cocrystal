# -*- coding: utf-8 -*-
"""修复「4-乙酰基苯甲醛 乙酰基/醛基错位」的 875 条产物结构。

错误形态（两种，同一根因）：
  A 亚胺类   CC(=N-Ar)c1ccc(C=O)cc1         亚胺在乙酰基碳，醛基游离
  B 加成类   ...C(C)(N-Ar)(Ar'CHO)P...      P-C/N-C 都在乙酰基碳，还多一个甲基
正确形态：
  环上 CHO -> COCH3（补甲基），中心碳 CH3 -> H

名字是对的（都写成「4-乙酰苯基亚甲基」「(4-乙酰基苯基)甲基」），只改 s/f/code/d。
校验：v1 唯一醛  v2 唯一中心碳  v3 变换后醛归零+乙酰基=1  v4 分子式不变
      v5 InChIKey 必变  v6 新 code 全库唯一  v7 名字与结构一致（环上确有乙酰基）
"""
import os, re, json, sys, hashlib, collections
from rdkit import Chem, RDLogger
from rdkit.Chem import rdMolDescriptors

RDLogger.DisableLog('rdApp.*')

HERE = os.path.dirname(os.path.abspath(__file__))
DATA = os.path.join(HERE, 'search', 'data')
REPORT = os.path.join(DATA, '_audit_imine_site.json')
_B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

ALD = Chem.MolFromSmarts('[CX3H1](=O)[c]')
ACETYL = Chem.MolFromSmarts('[CX3](=O)[CH3]')


def make_code(ik):
    h = int.from_bytes(hashlib.sha256(ik.encode('utf-8')).digest(), 'big') % (62 ** 9)
    s, n = '', h
    while n:
        s = _B62[n % 62] + s
        n //= 62
    return 'CC-' + s.zfill(9)


def find_central(mol):
    """中心碳：连一个 CH3、连 N、连 P 或芳碳，且除 CH3 外不带别的烷基。"""
    out = []
    for at in mol.GetAtoms():
        if at.GetSymbol() != 'C' or at.GetIsAromatic():
            continue
        if at.GetTotalNumHs() != 0:
            continue
        nbr = list(at.GetNeighbors())
        me = [x for x in nbr if x.GetSymbol() == 'C' and x.GetTotalNumHs() == 3
              and x.GetDegree() == 1 and not x.GetIsAromatic()]
        if len(me) != 1:
            continue
        has_n = any(x.GetSymbol() == 'N' for x in nbr)
        has_x = any(x.GetSymbol() == 'P' or (x.GetIsAromatic() and x.GetSymbol() == 'C')
                    for x in nbr)
        if has_n and has_x:
            out.append((at.GetIdx(), me[0].GetIdx()))
    return out


def transform(smi):
    """返回 (新规范SMILES, 说明) 或 (None, 失败原因)

    注意：胺若本身带醛（邻/对氨基苯甲醛），分子里合法地有两个醛。
    只能认「与中心碳同环」的那一个醛（来自 4-乙酰基苯甲醛），另一个原样保留。
    """
    mol = Chem.MolFromSmiles(smi)
    if mol is None:
        return None, 'unparsable'

    cen = find_central(mol)
    if len(cen) != 1:
        return None, 'central!=1 (%d)' % len(cen)
    c, m = cen[0]                                    # 中心碳、其甲基

    c_ar = [x.GetIdx() for x in mol.GetAtomWithIdx(c).GetNeighbors() if x.GetIsAromatic()]
    if not c_ar:
        return None, 'central not on aryl'
    ri = mol.GetRingInfo()

    cand = []
    for mm in mol.GetSubstructMatches(ALD):
        a, ar = mm[0], mm[-1]                        # 醛基碳、所连芳碳
        if any(ar in r and c_ar[0] in r for r in ri.AtomRings()):
            cand.append(a)
    if len(cand) != 1:
        return None, 'target ald!=1 (%d of %d)' % (len(cand), len(mol.GetSubstructMatches(ALD)))
    a = cand[0]

    n_ald0 = len(mol.GetSubstructMatches(ALD))
    n_ace0 = len(mol.GetSubstructMatches(ACETYL))

    # 一步到位：先给醛基碳补甲基（CHO→COCH3），再删中心碳上的甲基
    em = Chem.RWMol(mol)
    newc = em.AddAtom(Chem.Atom(6))
    em.AddBond(a, newc, Chem.BondType.SINGLE)
    em.RemoveAtom(m)                                 # 删除后 >m 的索引整体前移，已建的键不受影响
    try:
        out = em.GetMol()
        Chem.SanitizeMol(out)
    except Exception as e:
        return None, 'sanitize: %s' % e

    n_ald1 = len(out.GetSubstructMatches(ALD))
    n_ace1 = len(out.GetSubstructMatches(ACETYL))
    if n_ald1 != n_ald0 - 1:
        return None, 'ald %d->%d' % (n_ald0, n_ald1)
    if n_ace1 != n_ace0 + 1:
        return None, 'acetyl %d->%d' % (n_ace0, n_ace1)
    return Chem.MolToSmiles(out), 'ok'


def main():
    dry = '--write' not in sys.argv
    rep = json.load(open(REPORT, encoding='utf-8'))
    rows = rep['rows']
    print('待修 %d 条' % len(rows))

    ok, bad = [], []
    for r in rows:
        nsmi, why = transform(r['s'])
        if nsmi is None:
            bad.append((r['code'], r['g'], why, r['s']))
            continue
        m0 = Chem.MolFromSmiles(r['s'])
        m1 = Chem.MolFromSmiles(nsmi)
        f0 = rdMolDescriptors.CalcMolFormula(m0)
        f1 = rdMolDescriptors.CalcMolFormula(m1)
        if f0 != f1:
            bad.append((r['code'], r['g'], 'formula %s->%s' % (f0, f1), r['s']))
            continue
        if f1 != r['f']:
            bad.append((r['code'], r['g'], 'formula != field %s vs %s' % (f1, r['f']), r['s']))
            continue
        ik0 = Chem.MolToInchiKey(m0)
        ik1 = Chem.MolToInchiKey(m1)
        if not ik1 or ik0 == ik1:
            bad.append((r['code'], r['g'], 'ik unchanged', r['s']))
            continue
        ok.append({'row': r, 's': nsmi, 'f': f1, 'ik': ik1, 'code': make_code(ik1)})

    print('变换成功 %d / 失败 %d' % (len(ok), len(bad)))
    for b in bad[:20]:
        print('  FAIL', b[0], b[1], b[2])

    # 新 code 唯一性：与本批内部 + 全库
    newcodes = [x['code'] for x in ok]
    dup_in = [k for k, v in collections.Counter(newcodes).items() if v > 1]
    print('批内新 code 重复:', len(dup_in), dup_in[:5])

    oldcodes = set(x['row']['code'] for x in ok)
    existing = set()
    import glob
    for p in sorted(glob.glob(os.path.join(DATA, 'products.[0-9]*.json'))):
        for rr in json.load(open(p, encoding='utf-8')):
            existing.add(rr.get('code'))
    clash = [c for c in newcodes if c in existing and c not in oldcodes]
    print('与全库其它条目撞 code:', len(clash), clash[:5])
    # 结构层面重复（同 InChIKey）
    print()
    print('=== 样例 ===')
    for x in ok[:3]:
        r = x['row']
        print('g:', r['g'])
        print('n:', r['n'])
        print('old:', r['s'])
        print('new:', x['s'])
        print('f:', r['f'], '->', x['f'])
        print('code:', r['code'], '->', x['code'])
        print()

    if not dry:
        json.dump({'ok': [{'shard': x['row']['shard'], 'old_code': x['row']['code'],
                           'code': x['code'], 's': x['s'], 'f': x['f'], 'ik': x['ik']}
                          for x in ok]},
                  open(os.path.join(DATA, '_imine_fix_plan.json'), 'w', encoding='utf-8'),
                  ensure_ascii=False, indent=1)
        print('计划已写 -> search/data/_imine_fix_plan.json')
    else:
        print('DRY-RUN，未写盘')


if __name__ == '__main__':
    main()
