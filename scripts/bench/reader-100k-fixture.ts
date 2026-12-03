const passage = '山路沿溪而上，清晨的微雨刚停。远处村庄的炊烟越过竹林，行人收起伞，听见石桥下的流水声。'
const names = '陈林赵孙李周吴郑王冯褚卫蒋沈韩杨朱秦许何吕施张孔曹严华魏陶姜'
let seed = 1927
const paragraphs = Array.from({length: 500}, () => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return (names[seed % names.length] + '来到山间。' + passage.slice(seed % 18) + passage.repeat(5)).slice(0, 200)
})
const raw = paragraphs.join('')
export const readerFixtures = {
  chapters: Array.from({length: 20}, (_, index) => raw.slice(index * 5000, (index + 1) * 5000)),
  paragraphs: [paragraphs.join('\n')],
  unbroken: [raw],
  mixed: [raw.slice(0,32000)+'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.repeat(160)+raw.slice(36160)],
}
export const memoFixture = raw.slice(0, 20000)
