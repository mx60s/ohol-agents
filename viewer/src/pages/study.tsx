// The study page (study.html): one section per proposal question. Charts: ../study/.
import { pageHref, west89 } from "../data/config.ts";
import { setClient } from "../data/client.ts";
import { installSyntheticIfRequested } from "../study/syntheticClient.ts";
import { StudyPage } from "../study/StudyPage.tsx";
import { mount } from "./mount.tsx";

// The older study dashboard expects a different experiment and data source.
if (west89) {
  window.location.replace(pageHref("about"));
} else {
  if (typeof window !== "undefined") installSyntheticIfRequested(window.location.search, setClient);
  mount(<StudyPage />);
}
