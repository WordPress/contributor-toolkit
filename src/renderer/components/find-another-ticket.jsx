import { Link, Stack, Text } from '@wordpress/ui';
import { findAnotherWords } from '../ticket-start.cjs';

/**
 * The ticket finder folded to one line, under a linked ticket (#745): the way
 * back to it, and, while it is open, the way to fold it again. Its words, and
 * whether it shows, are ticket-start.cjs's.
 *
 * @param {Object}   props
 * @param {boolean}  props.open     Whether the finder is showing.
 * @param {Function} props.onToggle Opens the finder, or folds it.
 */
export function FindAnotherTicket({ open, onToggle }) {
  const words = findAnotherWords(open);
  return (
    <Stack direction="row" gap="xs" wrap="wrap">
      <Text variant="body-md">{words.lead}</Text>
      <Text variant="body-md">
        <Link render={<button type="button" />} className="link-button" onClick={onToggle}>{words.action}</Link>
      </Text>
    </Stack>
  );
}
