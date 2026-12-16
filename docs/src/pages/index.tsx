import type { ReactNode } from 'react';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';
import Layout from '@theme/Layout';
import HomepageFeatures from '@site/src/components/HomepageFeatures';

export default function Home(): ReactNode {
  const { siteConfig } = useDocusaurusContext();
  return (
    <Layout
      title={`${siteConfig.projectName}`}
      description="Live chat for your own app: a Node WebSocket server, a headless client and a restyleable web component"
    >
      <main>
        <HomepageFeatures />
      </main>
    </Layout>
  );
}
