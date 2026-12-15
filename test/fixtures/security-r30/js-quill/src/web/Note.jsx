import DOMPurify from 'dompurify';
export function Note({ html }) {
  return <article className="note" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />;
}
