"""Optional browser smoke test. Requires Python Playwright and a running preview server."""
import os
import sys
from playwright.sync_api import sync_playwright, expect

base_url = os.environ.get("PHL_PREVIEW_URL", "http://127.0.0.1:5189")
errors = []
with sync_playwright() as p:
    browser = p.chromium.launch(headless=True, executable_path=os.environ.get("PHL_CHROMIUM"))
    try:
        page = browser.new_page(viewport={"width": 1440, "height": 960})
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.on("console", lambda message: errors.append(message.text) if message.type == "error" else None)
        page.goto(base_url)
        page.wait_for_load_state("networkidle")
        def button(name):
            return page.get_by_role("button", name=name, exact=True).first

        def menu_item(name):
            return page.get_by_role("menuitem", name=name, exact=True)

        expect(button("仅创建")).to_be_enabled()
        button("关闭新建实例").click()
        for label, path in [("环境", "versions"), ("Node 运行时", "runtimes"), ("DSH 版本", "versions"),
                            ("插件", "plugins"), ("模型", "api-config"), ("设置", "settings"), ("实例", "instances")]:
            button(label).click()
            expect(page).to_have_url(f"{base_url}/#/{path}")
            page.wait_for_load_state("networkidle")
            expect(page.locator("main")).not_to_be_empty()
            expect(page.get_by_role("status").filter(has_text="加载页面")).to_have_count(0)
            print(f"PASS navigation: {path}")
        button("新建实例").click()
        expect(page.get_by_text("高级设置", exact=True)).to_be_visible()
        expect(page.get_by_role("switch", name="自动分配端口")).not_to_be_visible()
        button("仅创建").click()
        expect(button("完成")).to_be_visible(timeout=45000)
        button("完成").click()
        expect(page.get_by_role("article")).to_have_count(1)
        expect(button("启动")).to_be_visible()
        print("PASS create without launching")

        button("更多操作").click()
        menu_item("复制实例").click()
        expect(menu_item("复制并试用新版")).to_be_visible()
        page.keyboard.press("Escape")
        expect(menu_item("复制实例")).to_be_focused()
        menu_item("导出实例").press("ArrowRight")
        expect(menu_item("可复用模板")).to_be_visible()
        page.keyboard.press("ArrowLeft")
        expect(menu_item("导出实例")).to_be_focused()
        page.keyboard.press("Escape")
        expect(button("更多操作")).to_be_focused()
        print("PASS instance menus")

        button("插件").click()
        button("随便看看").click()
        button("换一批").click()
        expect(page.locator("button[data-row]").first).to_be_visible()
        button("关闭").click()
        print("PASS plugin discovery")

        button("实例").click()
        button("导入 / 接入").click()
        menu_item("导入模板").click()
        expect(page).to_have_url(f"{base_url}/#/import-template")
        expect(page.get_by_text("从模板文件创建", exact=True)).to_be_visible()
        button("返回实例").click()
        expect(page.get_by_role("article")).to_have_count(1)
        print("PASS template import entry")
        # Also verify direct navigation to a lazy detail module with no matching instance.
        page.goto(f"{base_url}/#/instance/missing-smoke-test")
        page.wait_for_load_state("networkidle")
        expect(page.locator("main")).not_to_be_empty()
        expect(page.get_by_role("status").filter(has_text="加载页面")).to_have_count(0)
        print("PASS missing-instance detail page")
        if errors:
            raise AssertionError("Browser errors: " + "\n".join(errors))
        print("PASS no browser console errors")
    finally:
        browser.close()
sys.exit(0)
