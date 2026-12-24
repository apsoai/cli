package main

import (
	"context"
	"errors"
	"net/http"

	"app/autogen/dto"
	"app/autogen/handlers"
	"app/autogen/middleware"
	"app/autogen/models"
	"app/autogen/services"
	"github.com/gin-gonic/gin"
	"gorm.io/gorm"
)

func reportsError(c *gin.Context, err error) {
	switch {
	case errors.Is(err, services.ErrForbidden), errors.Is(err, middleware.ErrReference):
		c.JSON(http.StatusForbidden, gin.H{"error": err.Error()})
	case errors.Is(err, gorm.ErrRecordNotFound):
		c.Status(http.StatusNotFound)
	default:
		c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
	}
}

func registerScopedReports(api *gin.RouterGroup, db *gorm.DB) {
	projects := services.NewProjectScopedRepository(db)
	tasks := services.NewTaskScopedRepository(db)
	tickets := services.NewTicketScopedRepository(db)
	permissions := services.NewRolePermissionScopedRepository(db)
	reports := api.Group("/reports")

	reports.GET("/project/:projectId", handlers.Scoped(db, "Project", map[string]string{"projectId": "id"}), func(c *gin.Context) {
		row, err := projects.FindOne(c.Request.Context(), map[string]string{"id": c.Param("projectId")})
		if err != nil {
			reportsError(c, err)
			return
		}
		c.JSON(http.StatusOK, row)
	})
	reports.GET("/no-key-map/:projectId", handlers.Scoped(db, "Project", nil), func(c *gin.Context) {
		c.Status(http.StatusOK)
	})
	reports.GET("/projects", func(c *gin.Context) {
		ctx := c.Request.Context()
		where := map[string]string{"title": c.Query("title")}
		rows, err := projects.Find(ctx, where)
		if err != nil {
			reportsError(c, err)
			return
		}
		count, err := projects.Count(ctx, where)
		if err != nil {
			reportsError(c, err)
			return
		}
		c.JSON(http.StatusOK, gin.H{"rows": rows, "count": count})
	})
	reports.POST("/projects", handlers.Scoped(db, "Project", nil), func(c *gin.Context) {
		var input dto.ProjectCreate
		if err := c.ShouldBindJSON(&input); err != nil {
			c.Status(http.StatusBadRequest)
			return
		}
		row, err := projects.Create(c.Request.Context(), &input)
		if err != nil {
			reportsError(c, err)
			return
		}
		c.JSON(http.StatusCreated, row)
	})
	reports.PATCH("/projects/:id", handlers.Scoped(db, "Project", nil), func(c *gin.Context) {
		var input dto.ProjectUpdate
		if err := c.ShouldBindJSON(&input); err != nil {
			c.Status(http.StatusBadRequest)
			return
		}
		row, err := projects.Update(c.Request.Context(), map[string]string{"id": c.Param("id")}, &input)
		if err != nil {
			reportsError(c, err)
			return
		}
		c.JSON(http.StatusOK, row)
	})
	reports.DELETE("/projects/:id", handlers.Scoped(db, "Project", nil), func(c *gin.Context) {
		if err := projects.Delete(c.Request.Context(), map[string]string{"id": c.Param("id")}); err != nil {
			reportsError(c, err)
			return
		}
		c.Status(http.StatusNoContent)
	})
	reports.GET("/task/:id", handlers.Scoped(db, "Task", nil), func(c *gin.Context) {
		row, err := tasks.FindOne(c.Request.Context(), map[string]string{"id": c.Param("id")})
		if err != nil {
			reportsError(c, err)
			return
		}
		c.JSON(http.StatusOK, row)
	})
	reports.GET("/ticket/:id", handlers.Scoped(db, "Ticket", nil), func(c *gin.Context) {
		row, err := tickets.FindOne(c.Request.Context(), map[string]string{"id": c.Param("id")})
		if err != nil {
			reportsError(c, err)
			return
		}
		c.JSON(http.StatusOK, row)
	})
	reports.POST("/permissions", handlers.Scoped(db, "RolePermission", nil), func(c *gin.Context) {
		c.Status(http.StatusNoContent)
	})
	reports.POST("/permissions/direct", func(c *gin.Context) {
		var input dto.RolePermissionCreate
		if err := c.ShouldBindJSON(&input); err != nil {
			c.Status(http.StatusBadRequest)
			return
		}
		row, err := permissions.Create(c.Request.Context(), &input)
		if err != nil {
			reportsError(c, err)
			return
		}
		c.JSON(http.StatusCreated, row)
	})
	reports.GET("/audit", func(c *gin.Context) {
		a, ok := middleware.GetAuthContext(c)
		if !ok || a.ServiceID == "" {
			c.Status(http.StatusForbidden)
			return
		}
		var rows []models.Project
		if err := projects.Unscoped(c.Request.Context()).Find(&rows).Error; err != nil {
			reportsError(c, err)
			return
		}
		c.JSON(http.StatusOK, rows)
	})
	reports.GET("/background", func(c *gin.Context) {
		_, err := projects.Count(context.Background(), nil)
		c.JSON(http.StatusOK, gin.H{"refused": errors.Is(err, services.ErrForbidden)})
	})
}
