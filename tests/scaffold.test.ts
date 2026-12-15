describe('scaffold', () => {
  it.each(['server', 'client', 'element'])('loads %s entry', async (name) => {
    const mod = await import(`../src/${name}/index.js`);
    expect(mod).toBeDefined();
  });
});
