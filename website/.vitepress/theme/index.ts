import DefaultTheme from 'vitepress/theme'
import ProductExperience from './ProductExperience.vue'
import ProductLanding from './ProductLanding.vue'
import PlatformCards from './PlatformCards.vue'
import CompareHub from './CompareHub.vue'
import CompareArticle from './CompareArticle.vue'
import './custom.css'
import './landing.css'
import './motion.css'
import './companion-field.css'
import './platforms.css'
import './compare.css'
import './editorial/editorial.css'

export default {
  ...DefaultTheme,
  enhanceApp({ app }) {
    app.component('ProductExperience', ProductExperience)
    app.component('ProductLanding', ProductLanding)
    app.component('PlatformCards', PlatformCards)
    app.component('CompareHub', CompareHub)
    app.component('CompareArticle', CompareArticle)
  },
}
