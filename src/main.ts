import { createApp } from 'vue'
import { createPinia } from 'pinia'
import ElementPlus from 'element-plus'
import zhCn from 'element-plus/es/locale/lang/zh-cn'
import 'element-plus/dist/index.css'
import App from './App.vue'
import './style.css'

/*
 * 一个组件的渲染异常，不该把整个窗口的刷新一起冻住。
 *
 * 开发模式下 Vue 默认会把组件更新 / watcher 里抛出的错误再抛一遍（throwInDev），
 * 那个异常是从更新队列里出去的 —— 队列剩下的任务就此作废，界面停在上一帧，
 * 而 store 里的数据（比如"执行成功，3 行"）早就更新了。用户看到的就是
 * "点了执行，什么都没发生"，同时控制台里躺着一句没人看的 RangeError。
 *
 * 这里把它收下来：控制台照样打出完整错误和出错的组件，方便定位，
 * 但不再向上抛，后面的组件还能照常刷新。
 */
const app = createApp(App)

app.config.errorHandler = (err, _instance, info) => {
  console.error(`[界面异常] ${info}`, err)
}

app
  .use(createPinia())
  /*
   * 全量引入 Element Plus：按需引入要配 unplugin，多一层构建工具，
   * 而这套界面本来就重度使用它的弹窗/表单/消息，全量反而省心。
   *
   * size 统一走 small（24px 高 / 12px 字号）：这套界面的表头、列表行、
   * 工具条按钮都是 24–26px，表单控件按 EP 默认的 32px 会明显高出一截，
   * 一行表单看着比表格一整行还厚。全局定死小尺寸之后，各对话框、
   * 编辑器标签里的表单不用再逐个写 size="small"。
   */
  .use(ElementPlus, { locale: zhCn, size: 'small' })
  .mount('#app')
