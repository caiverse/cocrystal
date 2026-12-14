#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""全库命名批量整改（2026-12-03）。

只用**可证明安全**的机械规则，每条都能从名字本身或 a 字段自证；改不了的
（俗名、命名引擎错位、位次顺序）只统计不改，交人工。

P1 环位标小写 -> 大写            1h- / 2h- / 4h-  -> 1H- / 2H- / 4H-
P2 名称里的中文注释              （排除，酮）/（期望排除） 等整段删除
P3 DHP 取代基重复                N-(R)-R)-R)-  -> N-(R)-        （中英各一遍）
P4 英文多余位次                  1-heptyl-1--2,6- -> 1-heptyl-2,6-
P5 三嗪库中文片段丢括号          4-苯亚甲基 -> 4-(4-氯苯基)苯亚甲基（由 a 字段反推）
P6 中文名里的半角空格删除
P7 残留的 (h-phe-nhnh2) 记号删除

用法: python fix_names_batch.py --dry | python fix_names_batch.py
"""
import argparse, json, os, re, shutil, time, collections

DATA = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'search', 'data')
SHARD_RE = re.compile(r'products\.(\d+)\.json$')


# ---------- P1 ----------
def p1_locase(s):
    return re.sub(r'(?<![A-Za-z0-9])([0-9])[hnos](?=[-\[(])', lambda m: m.group(1) + 'H', s)


# ---------- P2 ----------
NOTE = re.compile(r'[（(][^）)]{0,30}(?:排除|待定|备注|存疑|未知|不反应|无产物)[^）)]{0,30}[）)]')


def p2_note(s):
    return NOTE.sub('', s)


# ---------- P3 ----------
def _take_group(s, i):
    """s[i] == '(' ，返回 (内容, 右括号后位置)。"""
    depth, j = 0, i
    while j < len(s):
        if s[j] == '(':
            depth += 1
        elif s[j] == ')':
            depth -= 1
            if depth == 0:
                return s[i + 1:j], j + 1
        j += 1
    return None, None


def p3_dup(name, heads):
    """N-(R)-R)-R)-body  ->  N-(R)-body；heads 为可接受的前缀列表（如 ['N-', 'diethyl 1-']）。"""
    for head in heads:
        if not name.startswith(head + '('):
            continue
        R, after = _take_group(name, len(head))
        if R is None or after is None:
            continue
        rest = name[after:]
        removed = 0
        for cut in range(1, 8):                   # 重复段被吃掉的字符数（2 / 4 都出现过）
            hit = 0
            while rest.startswith('-' + R[cut:] + ')'):
                rest = rest[len(R) + 2 - cut:]
                hit += 1
            if hit:
                removed += hit
                break
        if not removed or not rest.startswith('-'):
            continue
        wrapped = R if re.fullmatch(r'[^\-()]+', R) else '(' + R + ')'
        return head + wrapped + rest
    return None


# ---------- P4 ----------
def p4_dash(s):
    return re.sub(r'-\d+--(?=\d)', '-', s) if '--' in s else s


# ---------- P5 ----------
def _frag(cn, strip_paren):
    c = re.sub(r'[（(].*?[）)]', '', cn) if strip_paren else cn
    c = c.strip()
    if c.endswith('甲醛'):
        return c[:-2] + '亚甲基'
    if c.endswith('醛'):
        return c[:-1] + '亚甲基'
    return None


def p5_triazine(r):
    a = r.get('a', '') or ''
    if '；' not in a:
        return None
    head = a.split('；')[0]
    parts = [re.sub(r'\s*\(CAS[^)]*\)', '', p).strip() for p in head.split('+')]
    n = r['n']
    # 逐个醛按 a 字段顺序替到对应槽位（BI 双缩合两槽可能同形，必须按序替换）
    changed = False
    for p in parts[1:]:
        if not p:
            continue
        old, new = _frag(p, True), _frag(p, False)
        if not old or not new or old == new:
            continue
        if old in n:
            n = n.replace(old, new, 1)
            changed = True
    return n if changed else None


# ---------- P8 嵌套取代基补括号 ----------
_SUB = ('氯|溴|氟|碘|甲基|乙基|丙基|异丙基|叔丁基|甲氧基|乙氧基|硝基|羟基|氨基|氰基|三氟甲基|三氟甲氧基|'
        '甲硫基|乙硫基|苯基|苯氧基|苄氧基|乙酰氧基|乙酰基|甲氧羰基|乙烯基|烯丙基|甲氧基甲基|羟甲基')
_RING = ('苯|吡啶|嘧啶|吡嗪|哒嗪|三嗪|萘|蒽|菲|芘|呋喃|噻吩|吡咯|咪唑|吡唑|三唑|噻唑|噁唑|噻二唑|'
         '噁二唑|吲哚|吲唑|喹啉|异喹啉|嘌呤|咔唑|芴|联苯|环己烷|环戊烷|金刚烷')
P8_ZH = re.compile(r'(?<=[0-9])-((?:\d+(?:,\d+)?-)?(?:%s)(?:%s)(?:基|亚甲基))(?=-)' % (_SUB, _RING))
P8_EN = re.compile(r'(?<=[0-9])-((?:\d+(?:,\d+)?-)?(?:chloro|bromo|fluoro|iodo|methyl|ethyl|propyl|methoxy|'
                   r'ethoxy|nitro|hydroxy|amino|cyano|trifluoromethyl|phenyl|phenoxy)(?:phenyl|pyridin|pyrimidin|'
                   r'naphthalen|furanyl|thiophen|pyrrol|imidazol|pyrazol|triazol|thiazol|indol|quinolin)'
                   r'(?:yl|methylene))(?=-)')


def p8_paren(s, rx):
    return rx.sub(lambda m: '-(' + m.group(1) + ')', s)


# ---------- P8 嵌套取代基补括号 ----------
# 只在“父位次-取代基环”这种缺括号时补：1-4-甲基苯基- -> 1-(4-甲基苯基)-
# 后顾断言排除已经是 (4-... 的情形，避免把 (4-甲基吡啶-2-基) 再包一层。
P8SUB = ('氯|溴|氟|碘|甲基|乙基|丙基|异丙基|叔丁基|甲氧基|乙氧基|硝基|羟基|氨基|氰基|三氟甲基|'
         '三氟甲氧基|甲硫基|乙硫基|苯氧基|苄氧基|乙酰氧基|乙酰基|甲氧羰基|乙烯基|烯丙基|苯基')
P8RING = ('苯|吡啶|嘧啶|吡嗪|哒嗪|三嗪|萘|蒽|菲|芘|呋喃|噻吩|吡咯|咪唑|吡唑|三唑|噻唑|噁唑|'
          '噻二唑|噁二唑|吲哚|吲唑|喹啉|异喹啉|嘌呤|咔唑|芴|联苯|环己烷|环戊烷|金刚烷')
P8_ZH = re.compile(r'(?<![（(]\d)(?<=[0-9])-(\d+(?:,\d+)?-(?:%s)(?:%s)(?:基|亚甲基))(?=-)' % (P8SUB, P8RING))


# ---------- P6 / P7 ----------
def p6_space(s):
    # 只在汉字与非空格 ASCII 之间删空格；保留括号内的英文短语结构不被破坏
    return re.sub(r'(?<=' + '[\u4e00-\u9fff]' + r') (?=[\u4e00-\u9fff])|(?<=' + '[\u4e00-\u9fff]' + r') (?=[0-9A-Za-z])|(?<=[0-9A-Za-z]) (?=[\u4e00-\u9fff])', '', s)


def p7_residue(s):
    return re.sub(r'\s*\((?:h|H)-(?:phe|Phe)-NHNH2\)', '', s, flags=re.I)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry', action='store_true')
    ap.add_argument('--shards', type=int, nargs='*')
    a = ap.parse_args()

    man = json.load(open(os.path.join(DATA, 'products.manifest.json'), encoding='utf-8'))
    names = man['shards'] if os.path.exists(os.path.join(DATA, 'products.manifest.json')) else None
    if names:
        paths = sorted((int(SHARD_RE.search(s).group(1)), os.path.join(DATA, s)) for s in names)
    else:
        paths = sorted((int(m.group(1)), os.path.join(DATA, p)) for p in os.listdir(DATA)
                       if (m := SHARD_RE.fullmatch(p)))
    if a.shards:
        want = set(a.shards)
        paths = [(i, os.path.join(DATA, p)) for i, p in paths if i in want]
    else:
        paths = [(i, os.path.join(DATA, p)) for i, p in paths]

    bak = os.path.join(DATA, '_backup_namefix_%s' % time.strftime('%Y%m%d_%H%M%S'))
    if not a.dry:
        os.makedirs(bak, exist_ok=True)
    tot = collections.Counter()
    sample = collections.defaultdict(list)

    for i, p in paths:
        rs = json.load(open(p, encoding='utf-8'))
        ch = collections.Counter()
        for r in rs:
            n0, e0 = r.get('n', ''), r.get('e', '')
            n, e = n0, e0
            # P3 先做（它依赖原始括号结构）
            for head in ('N-',):
                x = p3_dup(n, ['N-'])
                if x:
                    n = x
                    ch['P3n'] += 1
                    if len(sample['P3n']) < 6:
                        sample['P3n'].append((n0, n))
                    break
            x = p3_dup(e, ['', 'diethyl ', 'dimethyl ', 'diisopropyl ', 'dibenzyl '])
            if x:
                e2 = x
            else:
                e2 = e
            # P3 的 head='' 分支会把 'ethyl 1-(...)' 也吃掉，统一按 'xxx 1-' 处理
            if e2 == e and re.search(r'\d-\(', e):
                mm = re.match(r'^(.*?\b1)-\(', e)
                if mm:
                    x = p3_dup(e, [mm.group(1) + '-'])
                    if x:
                        e2 = x
                        ch['P3e'] += 1
                        if len(sample['P3e']) < 6:
                            sample['P3e'].append((e0, e2))
            e = e2
            if '--' in e:
                e3 = p4_dash(e)
                if e3 != e:
                    ch['P4e'] += 1
                    if len(sample['P4e']) < 6:
                        sample['P4e'].append((e0, e3))
                    e = e3
            e4 = p1_locase(e)
            if e4 != e:
                ch['P1e'] += 1
                if len(sample['P1e']) < 6:
                    sample['P1e'].append((e0, e4))
                e = e4
            n5 = p2_note(n)
            if n5 != n:
                ch['P2n'] += 1
                if len(sample['P2n']) < 6:
                    sample['P2n'].append((n0, n5))
                n = n5
            n6 = p5_triazine(dict(r, n=n))
            if n6:
                ch['P5n'] += 1
                if len(sample['P5n']) < 6:
                    sample['P5n'].append((n, n6))
                n = n6
            n7 = p7_residue(n)
            e7 = p7_residue(e)
            if n7 != n or e7 != e:
                ch['P7'] += 1
                n, e = n7, e7
            n8b = P8_ZH.sub(lambda m: '-(' + m.group(1) + ')', n)
            if n8b != n:
                ch['P8n'] += 1
                if len(sample['P8n']) < 4:
                    sample['P8n'].append((n, n8b))
                n = n8b
            n8 = p6_space(n)
            if n8 != n:
                ch['P6n'] += 1
                if len(sample['P6n']) < 6:
                    sample['P6n'].append((n, n8))
                n = n8
            if n != n0 or e != e0:
                r['n'], r['e'] = n, e
        if ch:
            print('分片 %-3d %6d 条  %s' % (i, len(rs), dict(ch)))
            tot.update(ch)
            if not a.dry:
                shutil.copy2(p, os.path.join(bak, os.path.basename(p)))
                tmp = p + '.tmp'
                with open(tmp, 'w', encoding='utf-8') as f:
                    json.dump(rs, f, ensure_ascii=False, separators=(',', ':'))
                os.replace(tmp, p)      # 原子替换，避免另一个会话读到半截文件

    print('\n合计 %s' % dict(tot))
    for k, v in sample.items():
        print('\n==', k)
        for x in v:
            print('  旧:', x[0][:110])
            print('  新:', x[1][:110])
    if not a.dry:
        print('\n备份 ->', bak)


if __name__ == '__main__':
    main()
