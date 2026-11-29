import { Outlet, createRootRoute } from "@tanstack/react-router";
import { ThemeProvider } from "next-themes";

export const Route = createRootRoute({
	component: RootComponent,
});

function RootComponent() {
	return (
		<ThemeProvider attribute="class" defaultTheme="dark" enableSystem>
			<main className="relative flex min-h-svh w-full flex-col overflow-hidden bg-transparent">
				<Outlet />
			</main>
		</ThemeProvider>
	);
}
