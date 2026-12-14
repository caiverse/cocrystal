# -*- coding: utf-8 -*-
"""看门：等第一波 7 片(504-510)出结果就退出，好让主会话及时切到抽样收尾。

为什么要它：主进程按 26 个作业排队，第一波跑完会**立刻**再起 7 个全量作业(511~517)，
一跑就是 32 分钟/片、总共 3 小时。而结论其实只要看最脏的 510 就能定。
没人盯着就会白白多跑两小时，还可能赶上 HEAD 又改版把结果作废。

它只读文件、不渲染、不吃 CPU。退出即触发通知，主会话据此决定：
  · 510 归零 → 杀掉驱动，改用 --sample 2000 收尾剩余 19 片
  · 510 仍有缺陷 → 读 dump 定位分子族，再决定修还是剔
"""
import os, re, sys, time

LOGD = r'C:/Users/bc/cocrystal/.git/gate_all'
WAVE = list(range(504, 511))          # 第一波
DECISIVE = 510                        # 最脏的一片(旧版 2,899 条 / 12.15%)
DEADLINE = 95 * 60                    # 最多守 95 分钟


def job_of(sh):
    """片号 -> 作业日志路径（作业按 _gate_all 的切分顺序编号，1 片/作业）"""
    return os.path.join(LOGD, 'job%03d.log' % (sh - 504))


def summary(path):
    """已跑完则返回 (渲染数, 不合格数, 明细行)，否则 None"""
    if not os.path.exists(path):
        return None
    txt = open(path, encoding='utf-8', errors='replace').read()
    m = re.search(r'^合计:\s*渲染\s*(\d+)\s*条,\s*不合格\s*(\d+)\s*条', txt, re.M)
    if not m:
        return None
    rows = [l for l in txt.splitlines() if re.match(r'^\d{3}\s+\d+', l)]
    return int(m.group(1)), int(m.group(2)), rows


def main():
    t0 = time.time()
    while True:
        done = {}
        for sh in WAVE:
            s = summary(job_of(sh))
            if s:
                done[sh] = s
        dec = done.get(DECISIVE)
        if dec or len(done) == len(WAVE) or time.time() - t0 > DEADLINE:
            print('守望结束：第一波已完成 %d/%d 片，用时 %.0f 分钟'
                  % (len(done), len(WAVE), (time.time() - t0) / 60))
            tot = sum(v[0] for v in done.values())
            bad = sum(v[1] for v in done.values())
            print('第一波合计: 渲染 %d 条, 不合格 %d 条' % (tot, bad))
            for sh in sorted(done):
                n, f, rows = done[sh]
                print('  片%d: %d 条, 不合格 %d  %s' % (sh, n, f, ' | '.join(r.strip() for r in rows)))
            if DECISIVE in done:
                n, f, _ = done[DECISIVE]
                print('\n决定性判据 片%d: 不合格 %d 条  ->  %s'
                      % (DECISIVE, f, '归零，可切抽样收尾' if f == 0 else '有残留，需按族定位'))
            else:
                print('\n片%d 还没出结果（超时或被杀），需人工检查进程' % DECISIVE)
            return 0
        time.sleep(45)


if __name__ == '__main__':
    sys.exit(main())
