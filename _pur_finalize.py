# -*- coding: utf-8 -*-
"""嘌呤-6-硫醚库入库：去重结论剔除后追加分片 + fp 块 + 四处索引同步 + 交付 CSV。

用法
  python _pur_finalize.py --dry     只报告
  python _pur_finalize.py --write   写盘（先备份四个索引）
"""
import collections
import csv
import json
import os
import shutil
import struct
import sys

from rdkit import Chem, RDLogger
from rdkit.Chem import AllChem
RDLogger.DisableLog('rdApp.*')

ROOT = r'C:/Users/bc/cocrystal'
sys.path.insert(0, ROOT)
sys.path.insert(0, r'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司')
sys.path.insert(0, r'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司/product_search_build')
import _pur_common as P

DATA = ROOT + '/search/data'
DUPF = ROOT + '/_pur_dup.json'
ROWS = ROOT + '/_pur_rows.jsonl'
WSDIR = r'C:/Users/bc/WorkBuddy/长沙共晶科技有限公司'
SHARD_MAX = 22 * 1024 * 1024

G = '嘌呤-6-硫醚（6-巯基嘌呤巯基点击）'
CSVNAME = '嘌呤-6-硫醚（6-巯基嘌呤巯基点击）产物库_产物表_2026-12-08.csv'
CSD_DOC = 'CSD 全库结构比对未收录'

WRITE = '--write' in sys.argv

CO = Chem.MolFromSmarts('[CX3]=[OX1]')
EST = Chem.MolFromSmarts('[CX3](=O)[OX2H0][#6]')


def build_zd():
    zd = {P.PUR_CAS: (P.PUR_ZH, P.PUR_SMI), P.PUR_ZH: (P.PUR_ZH, P.PUR_SMI)}
    for cas, zh, en, smi, _sz, _se, _m in P.RECV:
        zd[cas or zh] = (zh, smi)
        zd[zh] = (zh, smi)
    return zd


def fp_bytes(smiles_list, radius=2, nbits=2048):
    buf = bytearray(struct.pack('<I', len(smiles_list)))
    for s in smiles_list:
        m = Chem.MolFromSmiles(s) if s else None
        if m is None:
            buf += struct.pack('<H', 0)
            continue
        on = sorted(AllChem.GetMorganFingerprintAsBitVect(m, radius, nBits=nbits).GetOnBits())
        buf += struct.pack('<H', len(on))
        for b in on:
            buf += struct.pack('<H', b)
    return bytes(buf)


def main():
    dup = json.load(open(DUPF, encoding='utf-8'))
    libdup_map = dup['lib']
    libdup = set(libdup_map.keys())
    csd = {k: v for k, v in dup['csd'].items() if v != 'N'}
    zd = build_zd()

    rows = [json.loads(l) for l in open(ROWS, encoding='utf-8')]
    k1 = [r for r in rows if r['code'] in libdup]
    k2 = [r for r in rows if r['code'] not in libdup and r['code'] in csd]
    keep = [r for r in rows if r['code'] not in libdup and r['code'] not in csd]
    print('候选 %d -> 入库 %d（线上库同结构 %d / CSD 命中 %d）'
          % (len(rows), len(keep), len(k1), len(k2)))
    if k2:
        print('   CSD 级次：' + ', '.join('%s:%d' % (k, sum(1 for r in k2 if csd[r['code']] == k))
                                       for k in ('A', 'B', 'C', 'T')))
    for r in k1 + k2:
        tag = ('线上库:%s' % (libdup_map.get(r['code'], {}).get('n', ''))) if r['code'] in libdup \
            else ('CSD:' + csd.get(r['code'], ''))
        print('   剔 %s | %s | %s' % (r['n'], r['s'], tag))

    recs = []
    for r in sorted(keep, key=lambda x: (x['n'], x['s'])):
        m = Chem.MolFromSmiles(r['s'])
        ri = m.GetRingInfo()
        x = collections.OrderedDict()
        x['rings'] = str(len(ri.AtomRings()))
        x['arom_rings'] = str(sum(1 for ring in ri.AtomRings()
                                  if all(m.GetAtomWithIdx(i).GetIsAromatic() for i in ring)))
        x['carbonyls'] = str(len(m.GetSubstructMatches(CO)))
        x['esters'] = str(len(m.GetSubstructMatches(EST)))
        x['n_nitrogen'] = str(sum(1 for a in m.GetAtoms() if a.GetSymbol() == 'N'))
        x['inchikey'] = r['ik']
        a_txt = []
        for p in [q.strip() for q in str(r['src_i']).split('+')]:
            nm, smi = zd.get(p, ('', ''))
            a_txt.append('%s (CAS %s%s)' % (nm or p, p, (', ' + smi) if smi else ''))
        recs.append(collections.OrderedDict([
            ('n', r['n']), ('e', r['e']), ('s', r['s']), ('f', r['f']), ('m', float(r['m'])),
            ('c', ''), ('g', G), ('k', 'product'),
            ('r', CSVNAME), ('a', '; '.join(a_txt)),
            ('d', CSD_DOC), ('x', x), ('o', ''), ('code', r['code']), ('ik', r['ik']),
        ]))

    shards, cur, cur_b = [], [], 0
    for rec in recs:
        b = len(json.dumps(rec, ensure_ascii=False, separators=(',', ':')).encode('utf-8')) + 1
        if cur and cur_b + b > SHARD_MAX:
            shards.append((cur, cur_b))
            cur, cur_b = [], 0
        cur.append(rec)
        cur_b += b
    if cur:
        shards.append((cur, cur_b))
    print('记录 %d 条 | 分片 %d 个：%s' % (len(recs), len(shards),
                                        ', '.join('%.2fMB' % (b / 1e6) for _, b in shards)))

    if not WRITE:
        print('\n[DRY] 未写入。加 --write 执行。')
        return

    bdir = os.path.join(DATA, '_backup_pur_20261208')
    os.makedirs(bdir, exist_ok=True)
    for f in ('products.manifest.json', 'stats.json', 'category_shards.json', 'fp_chunks.json'):
        shutil.copyfile(os.path.join(DATA, f), os.path.join(bdir, f))
    print('已备份 4 个索引 ->', bdir)

    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    stats = json.load(open(os.path.join(DATA, 'stats.json'), encoding='utf-8'))
    cat = json.load(open(os.path.join(DATA, 'category_shards.json'), encoding='utf-8'))
    fpc = json.load(open(os.path.join(DATA, 'fp_chunks.json'), encoding='utf-8'))

    # ★ 分片编号不连续（2026-12-08 撞车一次：0..548 里缺 542，len(shards)=548 正好撞上已存在的 products.548.json）
    #   新编号一律取「已登记编号最大值 + 1」，并断言目标文件不存在
    import re as _re
    nums = [int(_re.search(r'products\.(\d+)\.json', s).group(1)) for s in man['shards']]
    sn0 = max(nums) + 1
    for j in range(len(shards)):
        tgt = os.path.join(DATA, 'products.%d.json' % (sn0 + j))
        assert not os.path.exists(tgt), '目标分片已存在，拒绝覆盖: ' + tgt
    added = 0
    for j, (rs, _b) in enumerate(shards):
        sn = sn0 + j
        name = 'products.%d.json' % sn
        out = []
        for k, rec in enumerate(rs):
            new = collections.OrderedDict()
            new['i'] = '%d_%d' % (sn, k)
            for f in ('n', 'e', 's', 'f', 'm', 'c', 'g', 'k', 'r', 'a', 'd', 'x', 'o', 'code'):
                new[f] = rec[f]
            out.append(new)
        blob = json.dumps(out, ensure_ascii=False, separators=(',', ':'))
        nb = len(blob.encode('utf-8'))
        with open(os.path.join(DATA, name), 'w', encoding='utf-8', newline='') as f:
            f.write(blob)
        with open(os.path.join(DATA, 'fp.%d.bin' % sn), 'wb') as f:
            f.write(fp_bytes([r['s'] for r in out]))
        man['shards'].append(name)
        man['bytes'].append(nb)
        cat['shardOrder'] = list(man['shards'])
        cat['shardCounts'][name] = len(out)
        cat['byCategory'].setdefault(G, []).append(name)
        fpc['chunks'].append('fp.%d.bin' % sn)
        fpc['counts'].append(len(out))
        added += len(out)
        print('  写入 %s  %d 条  %.2f MB' % (name, len(out), nb / 1e6))

    man['count'] += added
    stats['total'] += added
    stats['with_smiles'] = stats.get('with_smiles', 0) + added
    stats['n_product'] = stats.get('n_product', 0) + 1
    stats['by_category'][G] = stats['by_category'].get(G, 0) + added
    stats['by_library'][CSVNAME] = stats['by_library'].get(CSVNAME, 0) + added
    lo = stats['library_order']
    if G not in lo:
        lo.insert(0, G)
    cat['count'] += added
    off = 0
    for s in cat['shardOrder']:
        cat['shardOffsets'][s] = off
        off += cat['shardCounts'][s]
    fpc['numRecords'] += added

    for f, obj in (('products.manifest.json', man), ('stats.json', stats),
                   ('category_shards.json', cat), ('fp_chunks.json', fpc)):
        json.dump(obj, open(os.path.join(DATA, f), 'w', encoding='utf-8'),
                  ensure_ascii=False, separators=(',', ':'))
    print('索引四处已同步 | manifest.count=%d stats.total=%d cat.count=%d fp.numRecords=%d n_product=%d'
          % (man['count'], stats['total'], cat['count'], fpc['numRecords'], stats['n_product']))

    p = os.path.join(WSDIR, CSVNAME)
    with open(p, 'w', encoding='utf-8-sig', newline='') as f:
        w = csv.writer(f)
        w.writerow(['序号', '类别', '中文名', '英文名', '分子式', '分子量', 'SMILES',
                    'InChIKey', '产品代码', '原料'])
        for k, rec in enumerate(recs, 1):
            w.writerow([k, G, rec['n'], rec['e'], rec['f'], rec['m'], rec['s'],
                        rec['ik'], rec['code'], rec['a']])
    print('交付 CSV -> %s  %d 条' % (p, len(recs)))


if __name__ == '__main__':
    main()
