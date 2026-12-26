/**
 * What the board says while there is no team on it: how to form the first one, and where the single sessions are.
 * @module nexus-stage/planning-empty
 */

/** Hidden until the board knows that it is empty. */
export function createEmptyBoardHint(opts: {
  onBuildTeam(): void
  onOpenNodes(): void
}): HTMLElement {
  const root = document.createElement('div')
  root.className = 'p-empty'
  root.hidden = true

  const card = document.createElement('div')
  card.className = 'p-empty-card'

  const title = document.createElement('div')
  title.className = 'p-empty-title'
  title.textContent = '画布还没有团队'

  const desc = document.createElement('p')
  desc.className = 'p-empty-desc'
  desc.textContent = '点「建队」，勾几个会话，起个名字，它们就排在这里。还没进队的会话在「节点」清单和左边的目录里。'

  const actions = document.createElement('div')
  actions.className = 'p-empty-actions'

  const buildBtn = document.createElement('button')
  buildBtn.type = 'button'
  buildBtn.className = 'p-empty-primary'
  buildBtn.textContent = '建队（G）'
  buildBtn.addEventListener('click', () => opts.onBuildTeam())

  const nodesBtn = document.createElement('button')
  nodesBtn.type = 'button'
  nodesBtn.textContent = '查看节点'
  nodesBtn.addEventListener('click', () => opts.onOpenNodes())

  actions.append(buildBtn, nodesBtn)
  card.append(title, desc, actions)
  root.appendChild(card)
  return root
}
