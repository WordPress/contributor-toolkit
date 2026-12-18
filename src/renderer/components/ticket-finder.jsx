import { useEffect, useId, useRef } from 'react';
import { Icon, chevronDown, chevronLeft, chevronRight, next, previous } from '@wordpress/icons';
import { Button, Card, Collapsible, EmptyState, IconButton, Notice, Stack, Tabs, Text } from '@wordpress/ui';
import { finderPage, finderStatus, finderTabs, finderWords, ticketRow } from '../ticket-finder.cjs';
import { Facts, OutLink, Waiting } from './ticket-card.jsx';
import { ReasonedUiButton } from './reasoned-button.jsx';

// One ticket: its summary as the link to it on Trac, and its details folded
// under it. The description is Trac wiki text, drawn as text, never markup.
// "Work on this ticket" is on every row, so it is named with the row's number.
function TicketRow({ ticket, words, onOpen, select }) {
  const row = ticketRow(ticket);
  const numberId = useId();
  const selectId = useId();
  // What the button says and why it is held differ by row (#745): a ticket
  // the site already has work on, the one it is on now. ticket-start.cjs's.
  const button = select ? select.button(ticket) : null;
  const selectButton = select ? (
    <ReasonedUiButton id={selectId} aria-labelledby={`${selectId} ${numberId}`} variant="outline" tone="neutral" size="compact" reason={button.reason} onClick={() => select.onSelect(ticket)}>
      {button.label}
    </ReasonedUiButton>
  ) : null;
  return (
    <li className="ticket-finder-row">
      {/* The number above the summary, or as the link when there is no summary. */}
      {row.summary ? <Text id={numberId} variant="body-sm" className="muted-label">{row.id}</Text> : null}
      <Text id={row.summary ? undefined : numberId} variant="body-md" className="ticket-finder-summary">
        <OutLink url={row.url} onOpen={onOpen}>{row.summary || row.id}</OutLink>
      </Text>
      {row.meta ? <Text variant="body-sm" className="muted-label">{row.meta}</Text> : null}
      {row.hasDetails ? (
        <Collapsible.Root render={<Stack direction="column" gap="sm" />}>
          <Stack direction="row" align="center" gap="md" wrap="wrap">
            <Collapsible.Trigger
              className="link-button ticket-pr-group-toggle"
              aria-describedby={numberId}
              render={(props, state) => (
                <button {...props} type="button">
                  <Icon icon={state.open ? chevronDown : chevronRight} size={16} />
                  {words.showDetails}
                </button>
              )}
            />
            {selectButton}
          </Stack>
          <Collapsible.Panel render={<Stack direction="column" gap="sm" className="ticket-finder-details" />}>
            <Facts facts={row} onOpen={onOpen} />
            {row.description ? <Text variant="body-sm" className="ticket-finder-description" render={<div />}>{row.description}</Text> : null}
            {row.truncated ? <Text variant="body-sm"><OutLink url={row.url} onOpen={onOpen}>{words.readRest}</OutLink></Text> : null}
          </Collapsible.Panel>
        </Collapsible.Root>
      ) : <Stack direction="row">{selectButton}</Stack>}
    </li>
  );
}

// How much of the list is shown, and the way between its pages.
function Pager({ words, paged, onPage }) {
  const go = (label, icon, page, disabled) => (
    <IconButton icon={icon} label={label} variant="minimal" tone="neutral" size="compact" disabled={disabled} onClick={() => onPage(page)} />
  );
  return (
    <nav aria-label={words.pages} className="ticket-finder-pager">
      <Text variant="body-sm" className="muted-label">{paged.showing}</Text>
      {paged.pages > 1 ? (
        <Stack direction="row" align="center" gap="xs">
          {go(words.firstPage, previous, 1, paged.isFirst)}
          {go(words.previousPage, chevronLeft, paged.page - 1, paged.isFirst)}
          <Text variant="body-sm" aria-live="polite">{paged.position}</Text>
          {go(words.nextPage, chevronRight, paged.page + 1, paged.isLast)}
          {go(words.lastPage, next, paged.pages, paged.isLast)}
        </Stack>
      ) : null}
    </nav>
  );
}

// One tab's list, in whichever state finderStatus says it is in.
function TabBody({ words, tab, finder, browseUrl, onOpen, select }) {
  const status = finderStatus({ view: finder.view, result: finder.result });
  const paged = finderPage(finder.tickets, finder.page);
  // A new page starts at the top of the list, not where the pager was.
  const listRef = useRef(null);
  const shownPage = useRef(paged.page);
  useEffect(() => {
    if (shownPage.current !== paged.page && listRef.current) listRef.current.scrollIntoView({ block: 'nearest' });
    shownPage.current = paged.page;
  }, [paged.page]);

  if (status.waiting) return <Waiting>{words.loading}</Waiting>;
  return (
    <Stack direction="column" gap="md">
      <Text variant="body-md" className="muted-label">{tab.lead}</Text>
      {status.failure ? (
        <Notice.Root intent="warning" spokenMessage={[status.failure.reason, status.failure.fallback].filter(Boolean).join(' ')}>
          <Notice.Title>{status.failure.reason}</Notice.Title>
          {status.failure.fallback ? <Notice.Description>{status.failure.fallback}</Notice.Description> : null}
          <Notice.Actions>
            <Button variant="outline" tone="neutral" size="compact" loading={finder.loading} loadingAnnouncement={words.refreshing} onClick={finder.refresh}>
              {words.tryAgain}
            </Button>
          </Notice.Actions>
        </Notice.Root>
      ) : null}
      {status.empty ? (
        <EmptyState.Root className="ticket-finder-empty">
          <EmptyState.Title>{words.emptyTitle}</EmptyState.Title>
          <EmptyState.Description>{words.emptyBody}</EmptyState.Description>
        </EmptyState.Root>
      ) : null}
      {paged.tickets.length ? (
        <>
          <ul ref={listRef} className="ticket-finder-list">
            {paged.tickets.map((ticket) => <TicketRow key={ticket.id} ticket={ticket} words={words} onOpen={onOpen} select={select} />)}
          </ul>
          <Pager words={words} paged={paged} onPage={finder.setPage} />
        </>
      ) : null}
      {status.readAt ? <Text variant="body-sm" className="muted-label">{status.readAt}</Text> : null}
      {finder.cutShort ? <Text variant="body-sm" className="muted-label">{finder.cutShort}</Text> : null}
      <Text variant="body-md"><OutLink url={browseUrl} onOpen={onOpen}>{words.seeAll}</OutLink></Text>
    </Stack>
  );
}

/**
 * The ticket finder (#745): open Trac tickets nobody has taken, in three tabs,
 * for a contributor who has not linked one yet. It draws what it is given:
 * its words and states are ticket-finder.cjs's, its lists use-ticket-finder's.
 *
 * @param {Object}   props
 * @param {Object}   props.finder       What useTicketFinder returns.
 * @param {Function} props.browseUrlFor A tab's query as Trac's own page, for "See all on Trac".
 * @param {Function} props.onOpen       Opens a page outside the app, given its address.
 * @param {?Object}  [props.select]     Starting work on a ticket: `{ onSelect(ticket), button(ticket) }`, where `button` gives each row's `{ label, reason }`. Without it, rows have no button.
 */
export function TicketFinderCard({ finder, browseUrlFor, onOpen, select = null }) {
  const words = finderWords();
  const titleId = useId();
  const tabs = finderTabs();
  return (
    <Card.Root className="ticket-finder-card" render={<section aria-labelledby={titleId} />}>
      <Card.Header render={<Stack direction="column" gap="xs" />}>
        <Stack direction="row" align="baseline" justify="space-between" gap="md" wrap="wrap">
          <Card.Title id={titleId} render={<h2 />}>{words.title}</Card.Title>
          {finder.result ? (
            <Button variant="minimal" tone="neutral" size="compact" loading={finder.loading} loadingAnnouncement={words.refreshing} onClick={finder.refresh}>
              {words.refresh}
            </Button>
          ) : null}
        </Stack>
        <Text variant="body-md" className="muted-label">{words.lead}</Text>
      </Card.Header>
      <Card.Content>
        <Tabs.Root value={finder.view} onValueChange={finder.setView} render={<Stack direction="column" gap="md" />}>
          <div className="card-tabs-bar">
            <Tabs.List variant="minimal" className="card-tabs">
              {tabs.map((tab) => <Tabs.Tab key={tab.view} value={tab.view}>{tab.label}</Tabs.Tab>)}
            </Tabs.List>
            <hr className="card-divider" />
          </div>
          {tabs.map((tab) => (
            <Tabs.Panel key={tab.view} value={tab.view} tabIndex={-1}>
              {tab.view === finder.view ? <TabBody words={words} tab={tab} finder={finder} browseUrl={browseUrlFor(tab.view)} onOpen={onOpen} select={select} /> : null}
            </Tabs.Panel>
          ))}
        </Tabs.Root>
      </Card.Content>
    </Card.Root>
  );
}
