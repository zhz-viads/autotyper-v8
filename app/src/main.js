import { createApp } from 'vue'
import App from './App.vue'
import { installWatermark } from './watermark.js'
createApp(App).mount('#app')
installWatermark()
