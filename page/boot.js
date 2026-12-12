// 把 magpie 窗口里的这一页导航到 mitok 的本机面板服务。页面沙盒不能联网，所以不探测服务，只跳转；
// 端口取插件选项（服务启动时用的也是它），主题跟随 magpie 窗口。
;(async () => {
  const theme = await window.magpie?.ready.catch(() => null)
  const options = await window.magpie?.options.get().catch(() => null)
  const url = new URL(window.magpie?.service || `http://127.0.0.1:${Number(options?.port) || 3516}/`)
  if (theme) url.searchParams.set("theme", theme.dark ? "dark" : "light")
  location.replace(url.href)
})()
