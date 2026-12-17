# 總表工具的測試：python -m unittest skills/overview/test_overview.py（或在本目錄 python test_overview.py）
import os
import subprocess
import sys
import tempfile
import re
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import overview  # noqa: E402

with open(os.path.join(HERE, "examples", "overview.md"), encoding="utf-8") as _fh:
    EXAMPLE = _fh.read()


def errs(text):
    return overview.parse(text)[1]


class CheckTest(unittest.TestCase):
    def test_example_passes(self):
        self.assertEqual(errs(EXAMPLE), [])

    def test_missing_header_field(self):
        self.assertTrue(any("頁面" in e for e in errs(EXAMPLE.replace("- 頁面：未發佈\n", ""))))

    def test_bad_overview_state(self):
        self.assertTrue(any("頁首「狀態」" in e for e in errs(EXAMPLE.replace("- 狀態：進行中", "- 狀態：做到一半"))))

    def test_bad_item_status(self):
        self.assertTrue(any("狀態只能是" in e for e in errs(EXAMPLE.replace("| 排隊 | — | 計畫", "| 待辦 | — | 計畫"))))

    def test_duplicate_id(self):
        self.assertTrue(any("重複" in e for e in errs(EXAMPLE.replace("| P3 | 公會成員列表", "| P2 | 公會成員列表"))))

    def test_wrong_prefix_in_section(self):
        self.assertTrue(any("X<數字>" in e for e in errs(EXAMPLE.replace("| X4 | 換登入頁背景", "| P4 | 換登入頁背景"))))

    def test_extra_number_not_below_next(self):
        self.assertTrue(any("下一個插件編號" in e for e in errs(EXAMPLE.replace("- 下一個插件編號：X5", "- 下一個插件編號：X4"))))

    def test_waiting_without_numbers(self):
        self.assertTrue(any("要寫是哪幾個編號" in e for e in errs(EXAMPLE.replace("| 等你 | T1, A2 |", "| 等你 | — |"))))

    def test_bad_wait_format(self):
        self.assertTrue(any("「等你」寫" in e for e in errs(EXAMPLE.replace("T1, A2", "T1 和 A2"))))

    def test_no_system_with_items(self):
        t = EXAMPLE.replace("- 狀態：進行中", "- 狀態：沒有系統")
        self.assertTrue(any("應該是空的" in e for e in errs(t)))

    def test_no_system_empty_passes(self):
        t = (
            "# 總表：目前沒有進行中的系統\n- 狀態：沒有系統\n- 開始：—\n- 頁面：未發佈\n- 下一個插件編號：X1\n"
            "- 更新：2026-12-16 10:00\n- 現況：維護中\n\n## 工項\n| 編號 | 工項 | 狀態 | 等你 | 細節 |\n|---|---|---|---|---|\n\n"
            "## 插件\n| 編號 | 插件 | 狀態 | 等你 | 細節 |\n|---|---|---|---|---|\n\n## 結束檢查\n- todo.md：未過\n"
        )
        self.assertEqual(errs(t), [])

    def test_closing_with_open_items(self):
        self.assertTrue(any("還沒完成或放棄" in e for e in errs(EXAMPLE.replace("- 狀態：進行中", "- 狀態：結束中"))))

    def test_bad_close_line(self):
        self.assertTrue(any("todo.md：" in e for e in errs(EXAMPLE.replace("- todo.md：未過", "- todo.md：過了"))))

    def test_section_order(self):
        t = EXAMPLE.replace("## 插件", "## 插件TMP").replace("## 工項", "## 插件").replace("## 插件TMP", "## 工項")
        self.assertTrue(any("區段要依序" in e for e in errs(t)))

    def test_wrong_table_header(self):
        self.assertTrue(any("表頭" in e for e in errs(EXAMPLE.replace("| 編號 | 插件 |", "| 編號 | 名稱 |"))))

    def test_size_limit(self):
        rows = "".join(f"| X{n} | {'很長的插件名稱' * 8} | 完成 | — | — |\n" for n in range(5, 60))
        t = EXAMPLE.replace("- 下一個插件編號：X5", "- 下一個插件編號：X99").replace("| X4 | 換登入頁背景 | 排隊 | — | — |\n", "| X4 | 換登入頁背景 | 排隊 | — | — |\n" + rows)
        self.assertTrue(any("超過" in e for e in errs(t)))


class EdgeTest(unittest.TestCase):
    def test_bom_and_cr_only(self):
        self.assertEqual(errs("\ufeff" + EXAMPLE), [])
        self.assertEqual(errs(EXAMPLE.replace("\n", "\r")), [])

    def test_non_table_line_in_section(self):
        t = EXAMPLE.replace("| X4 | 換登入頁背景 | 排隊 | — | — |", "| X4 | 換登入頁背景 | 排隊 | — | — |\n- X9 隨手記一件 | 排隊")
        self.assertTrue(any("不是表格列" in e for e in errs(t)))

    def test_rows_without_header(self):
        t = EXAMPLE.replace("| 編號 | 插件 | 狀態 | 等你 | 細節 |\n|---|---|---|---|---|\n", "")
        self.assertTrue(any("表頭" in e for e in errs(t)))

    def test_empty_marker_allowed(self):
        t = EXAMPLE.replace("| X3 | 修好友列表閃退 | 進行中 | — | 進度檔 .claude/state/friend-crash.md |\n| X4 | 換登入頁背景 | 排隊 | — | — |\n", "目前沒有\n")
        self.assertEqual(errs(t), [])

    def test_dates_validated(self):
        self.assertTrue(any("「更新」" in e for e in errs(EXAMPLE.replace("- 更新：2026-12-16 10:30", "- 更新：剛剛"))))
        self.assertTrue(any("「開始」" in e for e in errs(EXAMPLE.replace("- 開始：2026-12-16", "- 開始：昨天"))))

    def test_done_with_wait(self):
        t = EXAMPLE.replace("| P1 | 公會 UI | 完成 | — |", "| P1 | 公會 UI | 完成 | T3 |")
        self.assertTrue(any("要清成" in e for e in errs(t)))


class PageTest(unittest.TestCase):
    def test_render_links_and_escape(self):
        t = EXAMPLE.replace("| X4 | 換登入頁背景 |", "| X4 | <b>背景</b> |")
        data, e = overview.parse(t)
        self.assertEqual(e, [])
        page = overview.render(data)
        self.assertIn('<a href="https://claude.ai/artifact/example-p2">報告</a>', page)
        self.assertIn("&lt;b&gt;背景&lt;/b&gt;", page)
        self.assertIn('id="p2"', page)
        self.assertIn("P2-T1", page)
        self.assertIn('name="claude:search"', page)

    def test_title_links_to_report(self):
        data, _ = overview.parse(EXAMPLE)
        page = overview.render(data)
        self.assertIn('<a class="title" href="https://claude.ai/artifact/example-p2">加入公會</a>', page)
        self.assertNotIn('<a class="title" href', page.split('id="p4"')[1].split("</li>")[0], "沒有報告的項目標題不是連結")

    def test_javascript_link_not_linked(self):
        t = EXAMPLE.replace("| X4 | 換登入頁背景 | 排隊 | — | — |", "| X4 | 換登入頁背景 | 排隊 | — | [x](javascript:alert(1)) |")
        data, _ = overview.parse(t)
        self.assertNotIn('href="javascript', overview.render(data))

    def test_page_refuses_bad_file(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "overview.md")
            with open(src, "w", encoding="utf-8") as fh:
                fh.write(EXAMPLE.replace("- 頁面：未發佈\n", ""))
            r = subprocess.run([sys.executable, os.path.join(HERE, "overview.py"), "--page", src], capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(r.returncode, 1)
            self.assertFalse(os.path.exists(os.path.join(d, "overview.html")))

    def test_page_writes_next_to_source(self):
        with tempfile.TemporaryDirectory() as d:
            src = os.path.join(d, "overview.md")
            with open(src, "w", encoding="utf-8") as fh:
                fh.write(EXAMPLE)
            r = subprocess.run([sys.executable, os.path.join(HERE, "overview.py"), "--page", src], capture_output=True, text=True, encoding="utf-8")
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
            self.assertTrue(os.path.exists(os.path.join(d, "overview.html")))



class SubItemTest(unittest.TestCase):
    def test_example_has_sub_items(self):
        self.assertIn("| P3-1 |", EXAMPLE)
        self.assertEqual(errs(EXAMPLE), [])

    def test_sub_item_needs_parent_above(self):
        t = EXAMPLE.replace("| P3-3 | 踢人與權限 | 排隊 | — | [母項報告](https://claude.ai/artifact/example-p3) |\n", "").replace(
            "| P4 | 公會聊天 | 排隊 | — | 計畫 plans/guild-chat.md |", "| P4 | 公會聊天 | 排隊 | — | 計畫 plans/guild-chat.md |\n| P9-1 | 沒有母項 | 排隊 | — | — |")
        self.assertTrue(any("母項 P9 要在它上面" in e for e in errs(t)))

    def test_sub_items_contiguous(self):
        self.assertIn("| P3-3 | 踢人與權限 | 排隊 | — | [母項報告]", EXAMPLE)
        t = EXAMPLE.replace("| P3-3 | 踢人與權限 | 排隊 | — | [母項報告](https://claude.ai/artifact/example-p3) |\n", "").replace(
            "| P4 | 公會聊天 | 排隊 | — | 計畫 plans/guild-chat.md |", "| P4 | 公會聊天 | 排隊 | — | 計畫 plans/guild-chat.md |\n| P3-3 | 踢人與權限 | 排隊 | — | — |")
        self.assertEqual(t.count("| P3-3 |"), 1)
        self.assertTrue(any("要緊接在母項 P3" in e for e in errs(t)))

    def test_parent_done_needs_kids_done(self):
        t = EXAMPLE.replace("| P3 | 公會成員列表（大，拆成子項） | 進行中 |", "| P3 | 公會成員列表（大，拆成子項） | 完成 |")
        self.assertTrue(any("還有子項 P3-2、P3-3" in e for e in errs(t)))

    def test_bad_sub_id(self):
        t = EXAMPLE.replace("| P3-3 |", "| P3-x |")
        self.assertTrue(any("P<數字>-<數字>" in e for e in errs(t)))

    def test_extra_sub_items(self):
        t = EXAMPLE.replace("| X3 | 修好友列表閃退 | 進行中 | — | 進度檔 .claude/state/friend-crash.md |",
                            "| X3 | 修好友列表閃退 | 進行中 | — | 進度檔 .claude/state/friend-crash.md |\n| X3-1 | 查 log | 完成 | — | — |")
        self.assertEqual(errs(t), [])

    def test_render_nests_and_folds(self):
        page = overview.render(overview.parse(EXAMPLE)[0])
        p3 = page.split('<li id="p3">')[1].split('<li id="p4">')[0]
        self.assertIn('<ul class="rows sub"><li id="p3-2">', p3, "沒做完的子項縮排在母項底下")
        self.assertIn('<details class="subdone"><summary>完成 1 項</summary>', p3, "做完的收起來")
        self.assertIn('<li id="p3-1">', p3.split("subdone")[1])
        self.assertIn('<span class="chip">P3-2-A1</span>', p3)
        self.assertEqual(page.count('<li id="p3-'), 3)


class AskSectionTest(unittest.TestCase):
    def test_example_ask_ok(self):
        self.assertIn("## 等你決定", EXAMPLE)
        self.assertEqual(errs(EXAMPLE), [])

    def test_ask_optional(self):
        t = re.sub(r"## 等你決定\n(?:\|.*\n)+\n", "", EXAMPLE).replace("- 下一個決定編號：A2\n", "")
        self.assertNotIn("等你決定", t)
        self.assertEqual(errs(t), [])

    def test_ask_must_be_first(self):
        block = re.search(r"## 等你決定\n(?:\|.*\n)+\n", EXAMPLE).group(0)
        t = EXAMPLE.replace(block, "").replace("## 結束檢查", block + "## 結束檢查")
        self.assertTrue(any("放最前面" in e for e in errs(t)))

    def test_ask_needs_a_b(self):
        t = EXAMPLE.replace("b：現在就同時做", "或者現在就同時做")
        self.assertTrue(any("至少要有「a：…」「b：…」" in e for e in errs(t)))

    def test_ask_id(self):
        t = EXAMPLE.replace("| A1 | P4 公會聊天", "| Q1 | P4 公會聊天")
        self.assertTrue(any("編號要是 A<數字>" in e for e in errs(t)))

    def test_ask_rendered_on_top_and_counted(self):
        page = overview.render(overview.parse(EXAMPLE)[0])
        self.assertLess(page.index('<section id="ask">'), page.index('<section id="items">'))
        self.assertIn('<span class="chip">總表-A1</span>', page)
        self.assertIn("<li>a：等 P3 做完再開", page)
        waits = sum(1 for sec in ("工項", "插件") for r in overview.parse(EXAMPLE)[0]["sections"][sec] if r["wait"] not in ("—", "-"))
        self.assertIn(f"{waits + 1} 件在等你", page)


class AskNumberTest(unittest.TestCase):
    def test_next_decision_required_with_rows(self):
        t = EXAMPLE.replace("- 下一個決定編號：A2\n", "")
        self.assertTrue(any("下一個決定編號" in e for e in errs(t)))

    def test_next_decision_must_exceed(self):
        t = EXAMPLE.replace("- 下一個決定編號：A2", "- 下一個決定編號：A1")
        self.assertTrue(any("不小於「下一個決定編號」A1" in e for e in errs(t)))

    def test_no_rows_no_field_ok(self):
        t = re.sub(r"## 等你決定\n(?:\|.*\n)+\n", "", EXAMPLE).replace("- 下一個決定編號：A2\n", "")
        self.assertEqual(errs(t), [])

if __name__ == "__main__":
    unittest.main()
