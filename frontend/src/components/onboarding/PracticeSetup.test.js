import { mount, flushPromises } from '@vue/test-utils'
import { describe, it, expect, vi } from 'vitest'
import PlaybookStarter from './PlaybookStarter.vue'
import PracticeReview from '../dashboard/PracticeReview.vue'
import api from '@/services/api'

vi.mock('@/services/api', () => ({default:{get:vi.fn(),post:vi.fn(),put:vi.fn(),delete:vi.fn()}}))
vi.mock('vue-router', () => ({ useRouter:()=>({push:vi.fn()}), useRoute: () => ({query:{starter:'1'}}) }))
vi.mock('@/composables/useAnalytics', () => ({useAnalytics:()=>({track:vi.fn()})}))
const options = {global:{stubs:{RouterLink:true}}}
const profile = {style:'swing',focus:'frequency',started_on:'2026-12-01'}
const button = (wrapper,text) => wrapper.findAll('button').find(b => b.text().includes(text))
async function choose(view, index, label) {
  await view.findAll('[role="combobox"]')[index].trigger('click')
  const option = [...document.querySelectorAll('[role="option"]')].find(el => el.textContent.trim() === label)
  expect(option).toBeTruthy()
  option.click()
  await flushPromises()
}

describe('practice screens', () => {
  it('waits for a closed session before offering a playbook starter', async () => {
    api.get.mockResolvedValue({ data: { profile: null, sessions: [] } })
    const view = mount(PlaybookStarter, options)
    await flushPromises()
    expect(view.find('details').exists()).toBe(false)
    view.unmount()
  })
  it('previews both paths without automatically calling AI or saving',async () => {
    api.get.mockResolvedValue({data:{profile,sessions:[{day:'2026-12-12',trades:1}]}})
    const view = mount(PlaybookStarter,options)
    await flushPromises()
    expect(view.text()).toContain('event risk')
    await button(view,'Preview template').trigger('click')
    expect(api.post).not.toHaveBeenCalled()
    expect(view.emitted('use')).toBeUndefined()
    api.post.mockResolvedValue({data:{draft:{name:'Review',rules:['Check','Pause']},days:2,style:'swing'}})
    await button(view,'Analyze my trades').trigger('click')
    await flushPromises()
    expect(api.post).toHaveBeenCalledWith('/playbooks/practice/suggest',{style:'swing',focus:'frequency',consent:true},expect.anything())
    await button(view,'Edit in profile').trigger('click')
    expect(view.emitted('use')[0][0]).toMatchObject({name:'Review',timeframe:'swing'})
    view.unmount()
  })
  it('opens on a draft that was finished while the user was away, until it is used',async () => {
    const task = {run_id:'r1',status:'done',response_status:200,response_body:{draft:{name:'Kept draft',rules:['Check','Pause']},days:4,style:'day'}}
    api.get.mockImplementation(async url => ({data:url.startsWith('/background-tasks/') ? {task} : {profile,sessions:[{day:'2026-12-12',trades:1}]}}))
    api.delete.mockResolvedValue({})
    const view = mount(PlaybookStarter,options)
    await flushPromises()
    expect(view.text()).toContain('Kept draft')
    expect(view.text()).toContain('Draft based on 4 trading dates.')
    expect(api.delete).not.toHaveBeenCalled()
    await button(view,'Edit in profile').trigger('click')
    expect(view.emitted('use')[0][0]).toMatchObject({name:'Kept draft',timeframe:'day',source:'ai'})
    expect(api.delete).toHaveBeenCalledWith('/background-tasks/r1')
    view.unmount()
  })
  it('saves a focus and lets the user review a real session',async () => {
    api.get.mockResolvedValue({data:{profile:null,sessions:[{day:'2026-12-12',net:-42,trades:2,wins:1,stops:0,kept:null}]}})
    api.put.mockResolvedValue({data:profile})
    const view = mount(PracticeReview,{...options,props:{first:true}})
    await flushPromises()
    expect(view.find('select').exists()).toBe(false)
    await choose(view,0,'Swing trader')
    await choose(view,1,'Avoid overtrading')
    await button(view,'Start a five').trigger('click')
    await flushPromises()
    expect(api.put).toHaveBeenCalledWith('/playbooks/practice',{style:'swing',focus:'frequency'})
    await button(view,'I missed').trigger('click')
    await flushPromises()
    expect(view.text()).toContain('1 of 5')
    expect(view.text()).toContain('Followed 0 of 1')
    view.unmount()
  })
  it('changes session and comparisons from the custom date menu',async () => {
    const sessions = [565.44,-177.15,32].map((net,i) => ({
      day:'2026-05-' + (12-i),net,trades:3,wins:3,stops:3,kept:null
    }))
    api.get.mockResolvedValue({data:{profile:null,sessions}})
    const view = mount(PracticeReview,options)
    await flushPromises()
    expect(view.find('select').exists()).toBe(false)
    expect(view.text()).toContain('$565.44')
    expect(view.findAll('dl svg')).toHaveLength(4)
    await choose(view,0,'May 11, 2026')
    expect(view.text()).toContain('-$177.15')
    expect(view.text()).toContain('vs $32.00')
    expect(view.text()).not.toContain('$565.44')
    await choose(view,0,'May 10, 2026')
    expect(view.text()).not.toContain('vs ')
    view.unmount()
  })
  it('renders the last review for this tab at once and keeps an auto-opened setup behind higher prompts',async () => {
    const sessions = [{day:'2026-12-12',net:12,trades:2,wins:1,stops:2,kept:null}]
    sessionStorage.setItem('practice-review-u1', JSON.stringify({profile:null,sessions}))
    api.get.mockReturnValue(new Promise(() => {}))
    const view = mount(PracticeReview,{...options,props:{first:true,userId:'u1',suppressSetup:true}})
    expect(view.emitted('setup-prompt').at(-1)).toEqual([true])
    expect(view.text()).toBe('')
    await view.setProps({suppressSetup:false})
    expect(view.text()).toContain('Set your review focus')
    await view.setProps({hidden:true})
    expect(view.text()).toBe('')
    view.unmount()
  })
})
