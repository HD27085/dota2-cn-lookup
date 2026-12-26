// One render job per hero. Replacing a job also invalidates both scheduled frames.
export function createHeroPanels({ $, state, releasePictures, renderModule, renderRankStats,
  renderSimpleSkills, renderSkills, renderRoutes, renderEquipmentPlans, renderItems,
  schedule = globalThis.requestAnimationFrame?.bind(globalThis) ?? (fn => setTimeout(fn, 0)) }) {
  let job;
  const panels = {
    'hero-ranks': [data => renderRankStats(data.ranks), '段位数据'],
    'hero-skills-simple': [data => renderSimpleSkills(data.builds), '简易加点'],
    'hero-skills': [data => renderSkills(data.builds), '逐次加点数据'],
    'hero-routes': [data => renderRoutes(data.builds), '常见加点路线'],
    'hero-equipment-plans': [data => renderEquipmentPlans(data.builds?.equipmentPlans, data.hero), '核心路线与情境装备'],
    'hero-items': [data => renderItems(data.builds), '分时装备数据'],
  };
  function paint(id) {
    if (job.painted.has(id)) return;
    job.painted.add(id);
    const [render, label] = panels[id];
    renderModule(id, () => render(job.data), `暂时无法显示${label}。`);
  }
  function renderSkillPanels() {
    if (!job || state.route.view !== 'hero') return;
    if (state.skillMode === 'simple') paint('hero-skills-simple');
    else {
      paint('hero-skills');
      paint('hero-routes');
    }
  }
  function clearHeroPanels() {
    job = null;
    releasePictures($('hero-equipment-plans'));
    releasePictures($('hero-items'));
    for (const id of Object.keys(panels)) $(id).replaceChildren();
  }
  function renderDeferredHero(data) {
    clearHeroPanels();
    const current = { data, painted: new Set() };
    job = current;
    const active = () => job === current && state.route.view === 'hero';
    schedule(() => {
      if (!active()) return;
      schedule(() => {
        if (!active()) return;
        paint('hero-ranks');
        renderSkillPanels();
        paint('hero-equipment-plans');
        paint('hero-items');
      });
    });
  }
  return { clearHeroPanels, renderDeferredHero, renderSkillPanels };
}
