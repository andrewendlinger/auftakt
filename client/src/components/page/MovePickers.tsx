import { useState, type MouseEvent } from 'react';
import type { ID, TreePage } from '../../api/types';
import { effectiveLayout, useMoveBereich, useMoveItem, useMovePage, usePageRefs } from '../../hooks';
import { sameList, withoutKey } from '../../lib/arrange';
import { KIND_OF_ITEM } from '../../lib/dragPayload';
import { bereichTitle, flatBereiche } from '../../lib/bereiche';
import type { PageTree } from '../../lib/pageTree';
import { appendIndex, isNoMove, moveRefusal, refRefusal } from '../../lib/treeMoves';
import { MoveIcon } from '../icons';
import { useHasOtherSeasons } from '../season/TransferDialog';
import { Btn, IconButton } from '../ui';
import { useItemMove, type ItemMoveRequest } from './arrangeCtx';
import { MenuItem, MenuSeparator, PagePicker, Panel, SeasonEntries, type SubTarget } from './ArrangeDialogs';
import { useGoToPage } from './atoms';

/** Every move the drags make, as a picker — the keyboard and menu path (SPEC: no gesture-only action). */
export type MovePick =
  | { kind: 'move-page'; pageId: ID }
  | { kind: 'also-under'; pageId: ID }
  | { kind: 'show-here'; underId: ID }
  | { kind: 'move-bereich'; pageId: ID; key: string }
  | { kind: 'move-item'; req: ItemMoveRequest };

export function MovePicker({ tree, pick, onClose }: { tree: PageTree; pick: MovePick; onClose: () => void }) {
  const movePage = useMovePage();
  const refs = usePageRefs();
  const moveBereich = useMoveBereich();
  const moveItem = useMoveItem();
  const name = (id: ID) => tree.byId.get(id)?.name ?? '';
  const types = [...tree.types.values()];
  const layoutOf = (p: TreePage) => effectiveLayout(p, tree.types.get(p.type_id));
  const done = (run: Promise<unknown>) => {
    onClose();
    void run;
  };

  switch (pick.kind) {
    case 'move-page': {
      const page = tree.byId.get(pick.pageId);
      if (!page) return null;
      return (
        <PagePicker
          tree={tree}
          title={`„${page.name}“ verschieben nach …`}
          intro="Die Seite kommt mit allem darunter als letzte Unterseite dorthin."
          disabledReason={(p) =>
            moveRefusal(tree, page.id, p.id) ??
            (isNoMove(tree, page.id, { parentId: p.id, index: appendIndex(tree, page.id, p.id) }) ? 'liegt schon hier' : null)
          }
          onPick={(to) =>
            done(movePage(page.id, { parent_id: to, index: appendIndex(tree, page.id, to) }, `„${page.name}“ liegt jetzt unter „${name(to)}“`))
          }
          onClose={onClose}
        />
      );
    }
    case 'also-under': {
      const page = tree.byId.get(pick.pageId);
      if (!page) return null;
      return (
        <PagePicker
          tree={tree}
          title={`„${page.name}“ auch zeigen unter …`}
          intro="Ein Verweis — die Seite bleibt, wo sie ist, und erscheint zusätzlich dort."
          disabledReason={(p) => refRefusal(tree, page.id, p.id)}
          onPick={(under) => done(refs.add(page.id, under, `„${page.name}“ erscheint jetzt auch unter „${name(under)}“`))}
          onClose={onClose}
        />
      );
    }
    case 'show-here': {
      const under = tree.byId.get(pick.underId);
      if (!under) return null;
      return (
        <PagePicker
          tree={tree}
          title={`Unter „${under.name}“ auch zeigen …`}
          intro="Eine Seite, die woanders liegt, erscheint zusätzlich hier — sie bleibt, wo sie ist."
          disabledReason={(p) => refRefusal(tree, p.id, under.id)}
          onPick={(id) => done(refs.add(id, under.id, `„${name(id)}“ erscheint jetzt auch unter „${under.name}“`))}
          onClose={onClose}
        />
      );
    }
    case 'move-bereich': {
      const page = tree.byId.get(pick.pageId);
      const layout = page ? layoutOf(page) : [];
      const b = flatBereiche(layout).find((x) => x.key === pick.key);
      if (!page || !b) return null;
      const title = bereichTitle(b, types);
      return (
        <PagePicker
          tree={tree}
          title={`„${title}“ verschieben nach …`}
          intro="Der Bereich kommt mit allen Einträgen ans Ende der anderen Seite."
          disabledReason={(p) => (p.id === page.id ? 'ist schon hier' : null)}
          onPick={(to) => done(moveBereich(page.id, b.key, to, `„${title}“ verschoben nach „${name(to)}“`, withoutKey(layout, b.key)))}
          onClose={onClose}
        />
      );
    }
    case 'move-item': {
      const { req } = pick;
      const kind = KIND_OF_ITEM[req.what.kind];
      const listsOf = (p: TreePage) => flatBereiche(layoutOf(p)).filter((b) => b.kind === kind);
      const subTargets = (p: TreePage): SubTarget[] => {
        const lists = listsOf(p);
        if (lists.length < 2) return [];
        const here = p.id === req.page_id;
        return lists.map((b) => ({
          key: b.key,
          label: bereichTitle(b, types),
          reason:
            here && sameList(layoutOf(p), kind, b.key, req.bereich_key)
              ? 'liegt schon hier'
              : here && req.sub
                ? 'bleibt bei ihrer Aufgabe'
                : null,
        }));
      };
      return (
        <PagePicker
          tree={tree}
          title={`„${req.label}“ verschieben nach …`}
          intro={req.sub ? 'Eine Unteraufgabe wird auf einer anderen Seite zur eigenen Aufgabe.' : undefined}
          disabledReason={(p) => (p.id === req.page_id && listsOf(p).length < 2 ? 'liegt schon hier' : null)}
          subTargets={subTargets}
          onPick={(to, key) => done(moveItem(req.what, req.page_id, { page_id: to, key }, `„${req.label}“ verschoben nach „${name(to)}“`))}
          onClose={onClose}
        />
      );
    }
  }
}

/** A page's „⋯" and right-click menu — in the page bar and on every sidebar row. */
export function PageMenu({
  tree,
  pageId,
  anchor,
  onPick,
  onAddCode,
  onClose,
}: {
  tree: PageTree;
  pageId: ID;
  anchor: DOMRect;
  onPick: (pick: MovePick) => void;
  /** Opens the header's Kürzel editor — so only the page bar's menu passes it, not a sidebar row's. */
  onAddCode?: () => void;
  onClose: () => void;
}) {
  const page = tree.byId.get(pageId);
  if (!page) return null;
  const isRoot = page.parent_id === null;
  const pick = (p: MovePick) => {
    onClose();
    onPick(p);
  };
  return (
    <Panel anchor={anchor} onClose={onClose} label="page-menu" width={260}>
      <div className="truncate px-2.5 pb-1 pt-1.5 text-xs font-medium text-neutral-500">{page.name}</div>
      <MenuItem tag="move-to" disabled={isRoot} hint="Ein anderes Zuhause im Seitenbaum" onClick={() => pick({ kind: 'move-page', pageId })}>
        Verschieben nach …
      </MenuItem>
      <MenuSeparator />
      <MenuItem tag="show-here" hint={`Eine andere Seite zusätzlich unter „${page.name}“ zeigen`} onClick={() => pick({ kind: 'show-here', underId: pageId })}>
        Hier auch zeigen …
      </MenuItem>
      <MenuItem tag="also-under" disabled={isRoot} hint="Ein Verweis — die Seite bleibt, wo sie ist" onClick={() => pick({ kind: 'also-under', pageId })}>
        Auch zeigen unter …
      </MenuItem>
      <SeasonEntries target={isRoot ? null : { kind: 'page', id: pageId }} onPicked={onClose} />
      {onAddCode && !page.code && (
        <>
          <MenuSeparator />
          <MenuItem
            tag="add-code"
            hint="Etwa „K3a“ — im Seitenbaum und auf Karten"
            onClick={() => {
              onClose();
              onAddCode();
            }}
          >
            Kürzel hinzufügen
          </MenuItem>
        </>
      )}
    </Panel>
  );
}

/** A reference row's menu: open the real page, or remove just the reference. */
export function RefMenu({
  tree,
  pageId,
  underId,
  anchor,
  onClose,
}: {
  tree: PageTree;
  pageId: ID;
  underId: ID;
  anchor: DOMRect;
  onClose: () => void;
}) {
  const go = useGoToPage(tree);
  const refs = usePageRefs();
  const page = tree.byId.get(pageId);
  const home = page?.parent_id == null ? undefined : tree.byId.get(page.parent_id);
  const under = tree.byId.get(underId);
  if (!page) return null;
  return (
    <Panel anchor={anchor} onClose={onClose} label="ref-menu" width={260}>
      <div className="truncate px-2.5 pb-1 pt-1.5 text-xs font-medium text-neutral-500">Verweis auf „{page.name}“</div>
      <MenuItem
        tag="open"
        hint={home ? `Liegt unter „${home.name}“` : undefined}
        onClick={() => {
          onClose();
          go(pageId);
        }}
      >
        Original öffnen
      </MenuItem>
      <MenuSeparator />
      <MenuItem
        tag="remove-ref"
        hint="Die Seite selbst bleibt unverändert"
        onClick={() => {
          onClose();
          void refs.remove(pageId, underId, `„${page.name}“ erscheint nicht mehr unter „${under?.name ?? ''}“`);
        }}
      >
        Verweis entfernen
      </MenuItem>
    </Panel>
  );
}

/**
 * A row's one move affordance: „Verschieben nach …" (the picker, on a page view) and „nach
 * Saison …". With only one of them there is no menu — the button is that action, or nothing.
 */
export function RowMoveButton({ req, dense }: { req: ItemMoveRequest; dense?: boolean }) {
  const itemMove = useItemMove();
  const others = useHasOtherSeasons();
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  if (!itemMove && !others) return null;
  const close = () => setAnchor(null);
  const title = others ? 'Verschieben …' : 'Verschieben nach …';
  const onClick = (e: MouseEvent<HTMLButtonElement>) =>
    others ? setAnchor(e.currentTarget.getBoundingClientRect()) : itemMove?.(req);
  const icon = <MoveIcon className="h-4 w-4" />;
  return (
    <>
      {dense ? (
        <IconButton size="sm" title={title} aria-label={title} aria-haspopup={others ? 'menu' : undefined} aria-expanded={others ? !!anchor : undefined} data-move-row onClick={onClick}>
          {icon}
        </IconButton>
      ) : (
        <Btn variant="ghost" title={title} aria-label={title} aria-haspopup={others ? 'menu' : undefined} aria-expanded={others ? !!anchor : undefined} data-move-row onClick={onClick}>
          {icon}
        </Btn>
      )}
      {anchor && (
        <Panel anchor={anchor} align="right" onClose={close} label="row-move" width={250}>
          <div className="truncate px-2.5 pb-1 pt-1.5 text-xs font-medium text-neutral-500">{req.label}</div>
          {itemMove && (
            <MenuItem
              tag="move-to"
              hint="Auf eine andere Seite oder in eine andere Liste"
              onClick={() => {
                close();
                itemMove(req);
              }}
            >
              Verschieben nach …
            </MenuItem>
          )}
          <SeasonEntries target={{ kind: req.what.kind, id: req.what.id, pageId: req.page_id, label: req.label }} onPicked={close} />
        </Panel>
      )}
    </>
  );
}
