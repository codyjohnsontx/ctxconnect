import * as React from "react";

type Element = { props: Record<string, unknown> & { children?: unknown } };

const internals = (React as unknown as Record<string, { H: unknown }>)
  .__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

/**
 * One mounted component without a browser: it keeps its state while its props
 * change under it, which a static render cannot show. It answers only the hooks
 * its callers use (`useState`, `useRef`, `useTransition`) and does not render
 * child components, so a test presses the handlers the component itself passes.
 */
export function mount<Props>(Component: (props: Props) => unknown, initial: Props) {
  const slots: unknown[] = [];
  let props = initial;
  let running: unknown;

  function render() {
    let next = 0;
    const slot = (first: () => unknown) => {
      const index = next++;
      if (!(index in slots)) {
        slots[index] = first();
      }
      return index;
    };
    const outer = internals.H;
    internals.H = {
      useState(first: unknown) {
        const index = slot(() => first);
        return [
          slots[index],
          (value: unknown) => {
            slots[index] = typeof value === "function" ? value(slots[index]) : value;
          },
        ];
      },
      useRef: (first: unknown) => slots[slot(() => ({ current: first }))],
      useTransition: () => [false, (run: () => unknown) => void (running = run())],
    };
    try {
      return Component(props);
    } finally {
      internals.H = outer;
    }
  }

  function* elements(node: unknown): Generator<Element> {
    if (Array.isArray(node)) {
      for (const child of node) {
        yield* elements(child);
      }
    } else if (node && typeof node === "object" && "props" in node) {
      yield node as Element;
      yield* elements((node as Element).props.children);
    }
  }

  return {
    /** The same component, handed new props, as a soft refresh does. */
    refresh(changed: Props) {
      props = changed;
    },
    /** The props of the first element showing now that matches, or undefined. */
    find(matches: (props: Element["props"]) => boolean) {
      return [...elements(render())].find((element) => matches(element.props))?.props;
    },
    /** Calls a handler of that element, and waits for the transition it starts. */
    async fire(matches: (props: Element["props"]) => boolean, handler: string, event: unknown = {}) {
      const target = this.find(matches);
      if (!target || target.disabled) {
        throw new Error(target ? "That control is disabled." : "Nothing on screen matches.");
      }
      (target[handler] as (event: unknown) => void)(event);
      await running;
    },
  };
}
