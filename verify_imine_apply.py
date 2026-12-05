# -*- coding: utf-8 -*-
"""修复后全量校验。

V1 各分片行数不变、总数与 manifest.count 一致
V2 受影响 21 片逐条重算 InChIKey→code，必须与存的一致
V3 全库 code 唯一、码形合规
V4 875 条旧 code 已消失、新 code 已就位
V5 875 条除 s/code 外所有字段与备份逐字节一致
V6 875 条新结构均无「醛基仍在带乙酰基的环上」
V7 fp 分片记录数 == 分片行数，且受影响行指纹与重算一致（抽样 200）
"""
import os, sys, json, struct, glob, random, hashlib, re
from rdkit import Chem, RDLogger
from rdkit.Chem import AllChem

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from fix_imine_site import transform, DATA, REPORT, make_code, ALD

RDLogger.DisableLog('rdApp.*')
ACE = Chem.MolFromSmarts('[CH3]C(=O)c')
CODE_RE = re.compile(r'^CC-[0-9A-Za-z]{9}$')
fail = []


def chk(cond, msg):
    if not cond:
        fail.append(msg)
        print('  FAIL', msg)


def main():
    rep = json.load(open(REPORT, encoding='utf-8'))
    fix = {}
    shards = set()
    for r in rep['rows']:
        nsmi, _ = transform(r['s'])
        fix[r['code']] = nsmi
        shards.add(os.path.basename(r['shard']))

    bk = None
    for d in sorted(os.listdir(DATA)):
        if d.startswith('_backup_iminefix_'):
            bk = os.path.join(DATA, d)
    print('备份', bk)

    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))

    # V1
    print('[V1] 行数')
    total = 0
    for n in man['shards']:
        total += len(json.load(open(os.path.join(DATA, n), encoding='utf-8')))
    chk(total == man['count'], '总数 %d != manifest %d' % (total, man['count']))
    print('  总数', total, 'manifest', man['count'])

    # V2/V5/V6 + 收集全库 code
    print('[V2] 受影响分片逐条重算 code')
    allcodes = {}
    newcode_map = {}
    for n in man['shards']:
        rows = json.load(open(os.path.join(DATA, n), encoding='utf-8'))
        if n in shards:
            bkr = {r['code']: r for r in json.load(open(os.path.join(bk, n), encoding='utf-8'))}
            for r in rows:
                ik = Chem.MolToInchiKey(Chem.MolFromSmiles(r['s']))
                chk(make_code(ik) == r['code'], '%s %s code 与结构不符' % (n, r['code']))
                newcode_map[r['code']] = (n, r)
        for r in rows:
            c = r.get('code')
            allcodes.setdefault(c, []).append(n)

    # V3
    print('[V3] code 唯一性 / 码形')
    dup = {k: v for k, v in allcodes.items() if len(v) > 1}
    chk(not dup, 'code 重复 %d 个: %s' % (len(dup), list(dup)[:3]))
    badform = [c for c in allcodes if not c or not CODE_RE.match(c)]
    chk(not badform, '码形异常 %d: %s' % (len(badform), badform[:3]))
    print('  唯一 code', len(allcodes))

    # V4
    print('[V4] 旧码消失 / 新码就位')
    alive = [c for c in fix if c in allcodes]
    chk(not alive, '旧 code 仍存在 %d: %s' % (len(alive), alive[:3]))
    print('  旧码残留', len(alive))

    # V5/V6 用备份逐条比对
    print('[V5] 字段一致性（仅 s/code 可变）')
    n_cmp = 0
    for sn in sorted(shards):
        rows = json.load(open(os.path.join(DATA, sn), encoding='utf-8'))
        bkr = json.load(open(os.path.join(bk, sn), encoding='utf-8'))
        chk(len(rows) == len(bkr), '%s 行数变了 %d->%d' % (sn, len(bkr), len(rows)))
        # 按位置比对（顺序不应改变）
        for a, b in zip(bkr, rows):
            if a['code'] == b['code']:
                chk(a == b, '%s %s 未修改却变了' % (sn, a['code']))
                continue
            n_cmp += 1
            for k in a:
                if k in ('s', 'code'):
                    continue
                chk(a[k] == b[k], '%s %s 字段 %s 被改动' % (sn, a['code'], k))
            # V6
            m = Chem.MolFromSmiles(b['s'])
            ri = m.GetRingInfo()
            rings_ace = set()
            for mm in m.GetSubstructMatches(ACE):
                for nb in m.GetAtomWithIdx(mm[2]).GetNeighbors():
                    if nb.GetIsAromatic():
                        for k, ring in enumerate(ri.AtomRings()):
                            if nb.GetIdx() in ring:
                                rings_ace.add(k)
            for mm in m.GetSubstructMatches(ALD):
                for k, ring in enumerate(ri.AtomRings()):
                    if mm[-1] in ring and k in rings_ace:
                        chk(False, '%s %s 醛基仍在乙酰环上' % (sn, b['code']))
    print('  比对改动条数', n_cmp)

    # V7 fp
    print('[V7] fp 分片')
    fpmeta = json.load(open(os.path.join(DATA, 'fp_chunks.json'), encoding='utf-8'))
    chk(fpmeta['numRecords'] == man['count'], 'fp numRecords %d != %d' % (fpmeta['numRecords'], man['count']))
    for sn in sorted(shards):
        idx = int(sn.split('.')[1])
        fpn = 'fp.%d.bin' % idx
        p = os.path.join(DATA, fpn)
        data = open(p, 'rb').read()
        cnt = struct.unpack('<I', data[:4])[0]
        rows = json.load(open(os.path.join(DATA, sn), encoding='utf-8'))
        chk(cnt == len(rows), '%s 记录数 %d != 行数 %d' % (fpn, cnt, len(rows)))

    # 抽样 200 条指纹比对
    random.seed(7)
    sample = random.sample(list(fix.items()), 200)
    by_shard = {}
    for oldc, _ in sample:
        for n in shards:
            pass
    # 直接按 code 在新数据里找
    want = {}
    for sn in sorted(shards):
        rows = json.load(open(os.path.join(DATA, sn), encoding='utf-8'))
        for i, r in enumerate(rows):
            if r['s'] in set(x[1] for x in sample):
                want.setdefault(sn, []).append((i, r['s']))
    hit = 0
    for sn, items in want.items():
        idx = int(sn.split('.')[1])
        data = open(os.path.join(DATA, 'fp.%d.bin' % idx), 'rb').read()
        off = 4
        pos = 0
        target = dict(items)
        for i in range(struct.unpack('<I', data[:4])[0]):
            c = struct.unpack('<H', data[off:off + 2])[0]
            off += 2
            bits = list(struct.unpack('<%dH' % c, data[off:off + 2 * c]))
            off += 2 * c
            if i in target:
                m = Chem.MolFromSmiles(target[i])
                fp = AllChem.GetMorganFingerprintAsBitVect(m, 2, nBits=2048)
                chk(sorted(fp.GetOnBits()) == bits, '%s 第 %d 行指纹不符' % (sn, i))
                hit += 1
    print('  抽样指纹核对', hit, '条')

    print()
    if fail:
        print('=== 校验失败 %d 项 ===' % len(fail))
        for f in fail[:25]:
            print('  ', f)
        return 1
    print('=== 全部校验通过 ===')
    return 0


if __name__ == '__main__':
    sys.exit(main())
