# -*- coding: utf-8 -*-
"""修正胺侧命名错误（只改 n/e，不动结构与 code）

hz_amine_to_n 对以下三类伯胺一律退化成无取代基的 hydroxyphenyl，且把 –SH 写成 –OH：
  · 带取代的氨基苯酚 → 丢甲基/氯
  · 氨基苯硫酚       → 巯基误写为羟基（元素都错）
  · 带取代的氨基苯甲酸 / 苯甲醛 → 丢甲基/甲氧基
同时把 '4h-1,2,4-三唑' 这类小写位次标统一为 '4H-'。

替换锚定 N-( 与 1-( 前缀（胺片段只出现在这两个位置，9-/4- 是芳基），不会误伤。

用法：python _rename_amines.py [--dry|--write] [--all]
      默认只处理 458–481（本次新增批次）。--all 处理全库。
"""
import glob, json, os, re, sys

DATA = 'C:/Users/bc/cocrystal/search/data'
PV_N = 2000

# CAS -> (旧英文片段, 新英文片段, 旧中文片段, 新中文片段)
REN = {
    '2835-98-5': ('2-hydroxyphenyl', '2-hydroxy-4-methylphenyl',
                  '2-羟基苯基', '2-羟基-4-甲基苯基'),
    '2836-00-2': ('3-hydroxyphenyl', '3-hydroxy-2-methylphenyl',
                  '3-羟基苯基', '2-甲基-3-羟基苯基'),
    '95-85-2':  ('2-hydroxyphenyl', '2-hydroxy-4-chlorophenyl',
                 '2-羟基苯基', '2-羟基-4-氯苯基'),
    '2835-99-6': ('4-hydroxyphenyl', '2-methyl-4-hydroxyphenyl',
                  '4-羟基苯基', '2-甲基-4-羟基苯基'),
    '137-07-5': ('2-hydroxyphenyl', '2-mercaptophenyl',
                 '2-羟基苯基', '2-巯基苯基'),
    '22948-02-3': ('3-hydroxyphenyl', '3-mercaptophenyl',
                   '3-羟基苯基', '3-巯基苯基'),
    '1193-02-8': ('4-hydroxyphenyl', '4-mercaptophenyl',
                  '4-羟基苯基', '4-巯基苯基'),
    '2941-78-8': ('2-carboxyphenyl', '2-carboxy-4-methylphenyl',
                  '2-羧基苯基', '2-羧基-4-甲基苯基'),
    '2840-76-8': ('3-carboxyphenyl', '2-methoxy-3-carboxyphenyl',
                  '3-羧基苯基', '2-甲氧基-3-羧基苯基'),
    '2486-70-6': ('4-carboxyphenyl', '2-methyl-4-carboxyphenyl',
                  '4-羧基苯基', '2-甲基-4-羧基苯基'),
    '90151-40-9': ('4-formylphenyl', '2-methoxy-4-formylphenyl',
                   '4-甲酰基苯基', '2-甲氧基-4-甲酰基苯基'),
    # 5-氨基间苯二甲酸：两个羧基在 3',5'，旧引擎错写成 3,4-（那是 4-氨基邻苯二甲酸）
    '99-31-0': ('3,4-dicarboxyphenyl', '3,5-dicarboxyphenyl',
                '3,4-二羧基苯基', '3,5-二羧基苯基'),
}
H_FIX = re.compile(r'(?<![\w-])(\d)h-')


def main():
    write = '--write' in sys.argv
    allshard = '--all' in sys.argv
    lo, hi = (0, 9999) if allshard else (458, 481)

    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    pvman = json.load(open(os.path.join(DATA, 'preview', 'manifest.json'), encoding='utf-8'))

    tot = 0
    touched = []
    for p in sorted(glob.glob(DATA + '/products.*.json')):
        m = re.match(r'products\.(\d+)\.json$', os.path.basename(p))
        if not m:
            continue
        sn = int(m.group(1))
        if not (lo <= sn <= hi):
            continue
        rows = json.load(open(p, encoding='utf-8'))
        n_fix = 0
        for r in rows:
            a = r.get('a', '')
            cas = next((c for c in REN if c in a), None)
            if not cas:
                continue
            oen, nen, ozh, nzh = REN[cas]
            ch = 0
            for pre in ('N-', '1-'):
                for buf, old, new in (('n', ozh, nzh), ('e', oen, nen)):
                    src, dst = '%s(%s)' % (pre, old), '%s(%s)' % (pre, new)
                    if src in r[buf]:
                        r[buf] = r[buf].replace(src, dst)
                        ch += 1
            # 小写位次标 4h- -> 4H-
            n2 = H_FIX.sub(r'\1H-', r['n'])
            e2 = H_FIX.sub(r'\1H-', r['e'])
            if n2 != r['n']:
                r['n'] = n2; ch += 1
            if e2 != r['e']:
                r['e'] = e2; ch += 1
            if ch:
                n_fix += 1
        if not n_fix:
            continue
        tot += n_fix
        touched.append((sn, os.path.basename(p), len(rows), n_fix))
        print('  %-20s 改名 %d / %d' % (os.path.basename(p), n_fix, len(rows)))
        if write:
            blob = json.dumps(rows, ensure_ascii=False, separators=(',', ':'))
            with open(p, 'w', encoding='utf-8', newline='') as f:
                f.write(blob)
            i = man['shards'].index(os.path.basename(p))
            man['bytes'][i] = len(blob.encode('utf-8'))
            pv = os.path.join(DATA, 'preview', os.path.basename(p).replace('.json', '.pv.json'))
            if os.path.exists(pv):
                with open(pv, 'w', encoding='utf-8', newline='') as f:
                    json.dump(rows[:PV_N], f, ensure_ascii=False, separators=(',', ':'))
                pvman[os.path.basename(p)] = {
                    'file': os.path.basename(pv), 'n': min(PV_N, len(rows)),
                    'total': len(rows), 'v': man['bytes'][i]}

    print('改名合计 %d 条，涉及 %d 个分片' % (tot, len(touched)))
    if not write:
        print('DRY-RUN（未写盘）'); return 0
    if not touched:
        return 0
    json.dump(man, open(os.path.join(DATA, 'products.manifest.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, indent=2)
    json.dump(pvman, open(os.path.join(DATA, 'preview', 'manifest.json'), 'w', encoding='utf-8'),
              ensure_ascii=False, separators=(',', ':'))
    print('manifest / preview 已更新')
    return 0


if __name__ == '__main__':
    sys.exit(main())
