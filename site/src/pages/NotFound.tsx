import { ButtonLink, Container, PageHead } from '../components/ui';

export function NotFound() {
  return (
    <div className="pt-36 pb-24 md:pt-48">
      <Container className="flex flex-col items-start gap-5">
        <PageHead eyebrow="404" title="Page" accent="not found">
          There is nothing at this address.
        </PageHead>
        <ButtonLink href="/" tone="primary">
          Back to the start
        </ButtonLink>
      </Container>
    </div>
  );
}
